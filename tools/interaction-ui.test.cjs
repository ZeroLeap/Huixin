'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.resolve(__dirname, '..');
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function setup() {
  const state = { posts: [], toasts: [], refreshes: 0, sessions: {} };
  const M = { settings: {}, isLiveMessage: (m) => m && (m.status === 'streaming' || m.status === 'stopping'), session: (sid) => state.sessions[sid],
    refreshSessions: async () => { state.refreshes++; } };
  const MH = { model: M, esc, actions: {}, views: {}, icon: () => '<i></i>', sym: () => '<i></i>', engineName: String,
    toast: (text) => state.toasts.push(text), api: { post: async (url, body) => { state.posts.push({ url, body: JSON.parse(JSON.stringify(body)) }); } } };
  const context = vm.createContext({ window: { MH }, document: { activeElement: null }, CSS: { escape: String }, URL,
    setTimeout, clearTimeout, setInterval, clearInterval, requestAnimationFrame: () => {}, Map, Set });
  vm.runInContext(fs.readFileSync(path.join(root, 'v05/js/agent-view.js'), 'utf8'), context);
  vm.runInContext(fs.readFileSync(path.join(root, 'v05/js/view-thread.js'), 'utf8').replace('let ctx = null;', 'let ctx = null; window.mountTest = (value) => { ctx = value; };'), context);
  return { state, M, MH, context };
}

function form(properties, required = Object.keys(properties)) {
  return { id: 'ir1', kind: 'mcpForm', status: 'pending', serverName: 'fixture-mcp', message: '请填写合成测试表单', requestedSchema: { type: 'object', properties, required, additionalProperties: false } };
}
function permissions() {
  return { id: 'ir1', kind: 'permissions', status: 'pending', reason: '合成权限测试', permissions: { fileSystem: { read: ['C:/fixture/read'], write: ['C:/fixture/write'] }, network: { enabled: true } } };
}

function fixture(env, request, values = {}, sid = 's1') {
  const attributes = new Map();
  const fields = Object.fromEntries(Object.entries(values).filter(([, value]) => !Array.isArray(value)).map(([key, value]) => [key, { value: String(value), type: 'text', disabled: false, dataset: { uqControl: 'ir:' + key } }]));
  const multi = Object.fromEntries(Object.entries(values).filter(([, value]) => Array.isArray(value)).map(([key, value]) => [key, value.map((index) => ({ value: String(index), checked: true, type: 'checkbox', disabled: false, dataset: { uqControl: 'ir:' + key + ':' + index } }))]));
  const selectedPermissions = [];
  const scope = { value: 'turn', type: 'select-one', dataset: { uqControl: 'perm:scope' } };
  const error = { hidden: true, textContent: '' };
  const button = { dataset: { decision: 'accept' }, disabled: false, closest: () => card };
  const card = {
    dataset: { sid, request: request.id, uqCard: sid + ':ir:' + request.id }, error, fields, multi, selectedPermissions, scope,
    setAttribute: (name, value) => attributes.set(name, value), getAttribute: (name) => attributes.get(name), removeAttribute: (name) => attributes.delete(name),
    querySelector(selector) {
      if (selector === '[data-ir-error]' || selector === '.uq-error') return error;
      if (selector === '[data-ir-scope]') return scope;
      const field = /^\[data-ir-field="(.*)"\]$/.exec(selector);
      if (field) return fields[field[1]] || null;
      const control = /^\[data-uq-control="(.*)"\]$/.exec(selector);
      if (control) return this.querySelectorAll('[data-uq-control]').find((x) => x.dataset.uqControl === control[1]) || null;
      return null;
    },
    querySelectorAll(selector) {
      const all = Object.values(fields).concat(Object.values(multi).flat(), selectedPermissions, scope);
      if (selector === 'input, select, textarea, button') return all.concat(button);
      if (selector === 'input, textarea') return Object.values(fields);
      if (selector === '[data-uq-control]') return all;
      if (selector === '[data-ir-permission]:checked') return selectedPermissions.filter((x) => x.checked);
      const choices = /^\[data-ir-choice="(.*)"\]:checked$/.exec(selector);
      if (choices) return multi[choices[1]] || [];
      return [];
    },
  };
  const message = { id: 'm1', engine: 'codex', status: 'streaming', interactionRequests: [request] };
  env.state.sessions[sid] = { id: sid, messages: [message] };
  env.context.window.mountTest({ id: sid, list: { querySelector: (selector) => selector === '[data-uq-card="' + card.dataset.uqCard + '"]' && request.status === 'pending' ? card : null } });
  const run = (action = 'accept') => { button.dataset.decision = action; return env.MH.actions['th-interaction-submit'](button); };
  const selectPermission = (kind, index = 0) => selectedPermissions.push({ type: 'checkbox', value: String(index), checked: true, disabled: false, dataset: { irPermission: kind, uqControl: 'perm:' + kind + ':' + index } });
  return { card, button, message, run, selectPermission };
}

test('workbench approval actions target each owning lane while navigation stays on the group', () => {
  const { context, M, MH } = setup();
  const sent = [];
  M.respond = async (...args) => { sent.push(args); };
  M.kick = () => {};
  const session = { id: 'group' };
  M.pendingApprovals = () => [
    { session, message: { engine: 'codex', laneSessionId: 'lane-a' }, approval: { id: 'ap1' } },
    { session, message: { engine: 'grok', laneSessionId: 'lane-b' }, approval: { id: 'ap2', canAllow: false } },
    { session: { id: 'direct' }, message: { engine: 'codex' }, approval: { id: 'ap3' } },
  ];
  vm.runInContext(fs.readFileSync(path.join(root, 'v05/js/view-workbench.js'), 'utf8')
    .replace('function collectAttention()', 'window.attention = collectAttention; function collectAttention()'), context);
  const entries = context.window.attention();
  assert.deepEqual(Array.from(entries, (item) => [item.sid, item.href]), [
    ['group', '#/task/group'], ['group', '#/task/group'], ['direct', '#/task/direct'],
  ]);
  for (const entry of entries) {
    for (const [button] of entry.actions.matchAll(/<button\b[^>]+>/g)) {
      const dataset = Object.fromEntries(Array.from(button.matchAll(/data-(\w+)="([^"]*)"/g), ([, key, value]) => [key, value]));
      MH.actions[dataset.action]({ dataset });
    }
  }
  assert.deepEqual(sent, [
    ['lane-a', 'ap1', 'reject'], ['lane-a', 'ap1', 'allow_once'], ['lane-b', 'ap2', 'reject'],
    ['direct', 'ap3', 'reject'], ['direct', 'ap3', 'allow_once'],
  ]);
});

test('permissions are explicit path/network choices, unchecked by default with turn scope first', () => {
  const { MH } = setup();
  const html = MH.msg.interactionCard(permissions(), { engine: 'codex', status: 'streaming' }, { id: 's1' });
  assert.match(html, /C:\/fixture\/read/);
  assert.match(html, /C:\/fixture\/write/);
  assert.match(html, /访问网络/);
  assert.doesNotMatch(html, /checked|selected/);
  assert.ok(html.indexOf('value="turn"') < html.indexOf('value="session"'));
});

test('permissions reject empty selection then submit only the selected subset', async () => {
  const env = setup();
  const req = permissions();
  const { card, run, selectPermission } = fixture(env, req);
  await run();
  assert.equal(env.state.posts.length, 0);
  assert.match(card.error.textContent, /勾选/);
  selectPermission('read');
  await run();
  assert.deepEqual(env.state.posts[0], { url: '/api/sessions/s1/interactions/ir1', body: { action: 'accept', permissions: { fileSystem: { read: ['C:/fixture/read'] } }, scope: 'turn' } });
  assert.equal(req.action, 'accept');
  assert.equal(req.status, 'answered');
});

test('permissions cannot manufacture paths or network access outside the request', async () => {
  const env = setup();
  const req = permissions();
  req.permissions.network = null;
  const { run, selectPermission } = fixture(env, req);
  selectPermission('network');
  await run();
  assert.equal(env.state.posts.length, 0);
});

test('permissions decline/cancel submit no granted capabilities', async () => {
  for (const action of ['decline', 'cancel']) {
    const env = setup();
    const { run } = fixture(env, permissions());
    await run(action);
    assert.deepEqual(env.state.posts[0].body, { action, permissions: {}, scope: 'turn' });
  }
});

test('MCP scalar form submits typed zero/false, enum and multi-select values and preserves text whitespace', async () => {
  const env = setup();
  const req = form({ text: { type: 'string' }, count: { type: 'integer', minimum: 0, maximum: 5 }, enabled: { type: 'boolean' },
    choice: { type: 'string', oneOf: [{ const: 'a', title: '方案 A' }, { const: 'b', title: '方案 B' }] },
    tags: { type: 'array', items: { anyOf: [{ const: 'x', title: 'X' }, { const: 'y', title: 'Y' }] }, minItems: 1 } });
  const { run, card } = fixture(env, req, { text: '  原样文本  ', count: '0', enabled: '1', choice: '1', tags: [0, 1] });
  await run();
  assert.deepEqual(env.state.posts[0].body, { action: 'accept', content: { text: '  原样文本  ', count: 0, enabled: false, choice: 'b', tags: ['x', 'y'] } });
  assert.equal(card.fields.text.value, '');
  assert.equal(req.content, undefined);
});

test('required choices remain independent when an optional Other field contains text', async () => {
  for (const multi of [false, true]) {
    const env = setup();
    const choices = { type: 'string', enum: ['A', 'B'] };
    const req = form({
      q: multi ? { type: 'array', items: choices, minItems: 1 } : choices,
      q_other: { type: 'string', title: 'Other' },
    }, ['q']);
    assert.equal(env.MH.msg.questionnaireFromInteraction(req), null);
    const html = env.MH.msg.interactionCard(req, { status: 'streaming', engine: 'antigravity' }, { id: 's1' });
    assert.match(html, /data-ir-field="q_other"/);
    assert.doesNotMatch(html, /data-ir-other-for|data-ir-paired-other/);
    const incomplete = fixture(env, req, { q: multi ? [] : '', q_other: '补充' });
    await incomplete.run();
    assert.equal(incomplete.card.error.hidden, false);
    assert.equal(env.state.posts.length, 0);
    await fixture(env, req, { q: multi ? [1] : '1', q_other: '补充' }).run();
    assert.deepEqual(env.state.posts[0].body, { action: 'accept', content: { q: multi ? ['B'] : 'B', q_other: '补充' } });
  }
});

test('form required, numeric bounds, invalid dates and multi-select bounds fail before sending', async () => {
  const cases = [
    [form({ text: { type: 'string' } }), { text: '' }],
    [form({ n: { type: 'integer', maximum: 3 } }), { n: '4' }],
    [form({ date: { type: 'string', format: 'date' } }), { date: '2026-02-31' }],
    [form({ tags: { type: 'array', items: { enum: ['x', 'y'] }, minItems: 2 } }), { tags: [0] }],
  ];
  for (const [req, values] of cases) {
    const env = setup();
    const { run, card } = fixture(env, req, values);
    await run();
    assert.equal(env.state.posts.length, 0);
    assert.equal(card.error.hidden, false);
  }
});

test('form optional blank fields are omitted and decline/cancel never collect content', async () => {
  const env = setup();
  const { run } = fixture(env, form({ note: { type: 'string' }, enabled: { type: 'boolean' } }, []), { note: '', enabled: '' });
  await run();
  assert.deepEqual(env.state.posts[0].body, { action: 'accept', content: {} });
  for (const action of ['decline', 'cancel']) {
    const next = setup();
    await fixture(next, form({ note: { type: 'string' } }), { note: 'must-not-submit' }).run(action);
    assert.deepEqual(next.state.posts[0].body, { action, content: null });
  }
});

test('unsupported schema renders a reason and disabled accept instead of silently omitting fields', () => {
  const { MH } = setup();
  for (const property of [{ type: 'object' }, { type: 'string', pattern: '.*' }, { type: 'string', format: 'password' }]) {
    const html = MH.msg.interactionCard(form({ unsupported: property }), { status: 'streaming', engine: 'codex' }, { id: 's1' });
    assert.match(html, /不支持|未支持/);
    assert.match(html, /disabled data-ir-unsupported="true"/);
  }
});

test('MCP URL is a separate user-click link; consent does not claim external authentication is complete', async () => {
  const env = setup();
  const req = { id: 'ir1', kind: 'mcpUrl', status: 'pending', url: 'https://example.com/verify', serverName: 'fixture' };
  const html = env.MH.msg.interactionCard(req, { status: 'streaming', engine: 'codex' }, { id: 's1' });
  assert.match(html, /href="https:\/\/example.com\/verify" target="_blank" rel="noopener noreferrer"/);
  assert.match(html, /打开页面不会提交同意/);
  assert.equal(env.state.posts.length, 0);
  await fixture(env, req).run();
  assert.deepEqual(env.state.posts[0].body, { action: 'accept', content: null });
  assert.ok(env.state.toasts.some((x) => /完成状态由工具确认/.test(x)));
  assert.ok(!env.state.toasts.some((x) => /认证成功/.test(x)));
});

test('unsafe URLs cannot become clickable links or be accepted', async () => {
  for (const url of ['javascript:alert(1)', 'data:text/html,test', 'https://user:pass@example.com/']) {
    const env = setup();
    const req = { id: 'ir1', kind: 'mcpUrl', status: 'pending', url };
    const html = env.MH.msg.interactionCard(req, { status: 'streaming', engine: 'codex' }, { id: 's1' });
    assert.doesNotMatch(html, /href=/);
    await fixture(env, req).run();
    assert.equal(env.state.posts.length, 0);
  }
});

test('slow submission blocks repeats; network failure restores editable draft without success', async () => {
  const env = setup();
  const req = form({ note: { type: 'string' } });
  const { run, card, button } = fixture(env, req, { note: 'draft' });
  let reject, calls = 0;
  env.MH.api.post = () => { calls++; return new Promise((_, no) => { reject = no; }); };
  const first = run();
  await run();
  assert.equal(calls, 1);
  assert.equal(button.disabled, true);
  reject(Object.assign(new Error('连接断开'), { status: 0 }));
  await first;
  assert.equal(card.fields.note.value, 'draft');
  assert.equal(button.disabled, false);
  assert.equal(req.status, 'pending');
  assert.equal(env.state.toasts.length, 0);
});

test('409 disables stale requests; an accepted response is not reversed by refresh failure', async () => {
  const env = setup();
  const { run, card, button } = fixture(env, form({ note: { type: 'string' } }), { note: 'draft' });
  env.MH.api.post = async () => { throw Object.assign(new Error('过期'), { status: 409 }); };
  await run();
  assert.equal(card.dataset.uqUnavailable, 'true');
  assert.equal(button.disabled, true);
  assert.equal(env.state.refreshes, 1);
  const next = setup();
  const req = form({ note: { type: 'string' } });
  next.M.refreshSessions = async () => { throw new Error('暂时离线'); };
  await fixture(next, req, { note: 'text' }).run();
  assert.equal(req.status, 'answered');
  assert.ok(next.state.toasts.some((x) => /操作已提交，状态暂未刷新/.test(x)));
});

test('late responses do not alter a different mounted session', async () => {
  const env = setup();
  const first = fixture(env, form({ note: { type: 'string' } }), { note: 'old' });
  let reject;
  env.MH.api.post = () => new Promise((_, no) => { reject = no; });
  const pending = first.run();
  const second = fixture(env, form({ note: { type: 'string' } }), { note: 'new' }, 's2');
  reject(Object.assign(new Error('断线'), { status: 0 }));
  await pending;
  assert.equal(second.card.error.textContent, '');
  assert.equal(second.card.fields.note.value, 'new');
});

test('stream redraw restores checkbox/select drafts only in the same interaction identity', () => {
  const env = setup();
  const req = permissions();
  const old = fixture(env, req);
  old.selectPermission('network'); old.card.scope.value = 'session'; old.card.setAttribute('aria-busy', 'true');
  const block = { contains: () => false, querySelectorAll: (sel) => sel === '[data-uq-card]' ? [old.card] : [] };
  const saved = env.MH.msg.captureState(block);
  const next = fixture(env, permissions()); next.selectPermission('network'); next.card.selectedPermissions[0].checked = false;
  env.MH.msg.restoreState({ querySelectorAll: () => [], querySelector: (selector) => selector === '[data-uq-card="s1:ir:ir1"]' ? next.card : null }, saved);
  assert.equal(next.card.selectedPermissions[0].checked, true);
  assert.equal(next.card.scope.value, 'session');
  assert.equal(next.button.disabled, true);
});

test('resolved/unsupported interaction cards never expose submission controls or echoed contents', () => {
  const { MH } = setup();
  for (const status of ['answered', 'expired', 'unsupported']) {
    const req = { ...form({ note: { type: 'string' } }), status, content: { note: 'do-not-echo' }, unsupportedReason: '<custom schema>' };
    const html = MH.msg.interactionCard(req, { status: 'streaming', engine: 'codex' }, { id: 's1' });
    assert.doesNotMatch(html, /th-interaction-submit|do-not-echo/);
    if (status === 'unsupported') assert.match(html, /&lt;custom schema&gt;/);
    if (status === 'expired') {
      const timedOut = MH.msg.interactionCard({ ...req, decisionReason: 'timeout' }, { status: 'streaming', engine: 'codex' }, { id: 's1' });
      assert.match(timedOut, /交互请求已失效：等待超时/);
      assert.doesNotMatch(timedOut, /do-not-echo/);
    }
  }
  const completed = MH.msg.interactionCard({
    id: 'ir-url', kind: 'mcpUrl', status: 'answered', action: 'accept', externalStatus: 'completed', url: 'https://example.com/verify',
  }, { status: 'streaming', engine: 'grok' }, { id: 's1' });
  assert.match(completed, /已同意外部交互，工具已通知流程结束/);
  assert.doesNotMatch(completed, /登录成功/);
  const pendingNotice = MH.msg.interactionCard({
    id: 'ir-url', kind: 'mcpUrl', status: 'pending', externalStatus: 'completed', url: 'https://example.com/verify', serverName: 'fixture',
  }, { status: 'streaming', engine: 'grok' }, { id: 's1' });
  assert.match(pendingNotice, /工具已通知这次外部流程结束/);
  assert.match(pendingNotice, /不表示登录成功/);
  assert.match(pendingNotice, /th-interaction-submit/);
});

test('Antigravity ask_question elicitation pairs Other inputs inline, renders clickable choices with Recommended pill and localizes header', () => {
  const { MH } = setup();
  const req = {
    id: 'ir-ask',
    kind: 'mcpForm',
    status: 'pending',
    serverName: 'Antigravity',
    message: 'The agent has 2 questions.',
    requestedSchema: {
      type: 'object',
      properties: {
        q0: {
          type: 'string',
          title: '项目文件夹希望改成什么名字？',
          enum: ['(Recommended) 文件夹改为「彗心」', '继续沿用「MH」'],
        },
        q0_other: {
          type: 'string',
          title: 'Other',
          description: 'Optional free-form answer to: 项目文件夹希望改成什么名字？',
        },
        q1: {
          type: 'string',
          title: '根目录启动脚本 `打开MH.cmd` 如何处理？',
          enum: ['(Recommended) 替换为「打开彗心.cmd」', '两者同时保留'],
        },
        q1_other: {
          type: 'string',
          title: 'Other',
          description: 'Optional free-form answer to: 根目录启动脚本 `打开MH.cmd` 如何处理？',
        },
      },
      required: [],
      additionalProperties: false,
    },
  };
  const html = MH.msg.interactionCard(req, { status: 'streaming', engine: 'antigravity' }, { id: 's1' });
  assert.match(html, /需要你确认 · 2 个问题/);
  assert.doesNotMatch(html, /The agent has 2 questions/);
  assert.doesNotMatch(html, /Optional free-form answer to:/);
  assert.doesNotMatch(html, /<select\b/);
  assert.match(html, /<span class="uq-rec">推荐<\/span><b>文件夹改为「彗心」<\/b>/);
  assert.match(html, /<code class="ir-code">打开MH\.cmd<\/code>/);
  assert.match(html, /data-ir-field="q0"/);
  assert.match(html, /data-ir-field="q0_other" data-ir-other-for="q0"/);
  assert.match(html, /data-ir-field="q1_other" data-ir-other-for="q1"/);
  assert.doesNotMatch(html, /class="ir-optional"/);
  assert.match(html, /提交表单/);
});

test('interaction submission routes to message.laneSessionId in team lane sessions without ReferenceError', async () => {
  const env = setup();
  const req = form({ note: { type: 'string' } });
  const { run, message } = fixture(env, req, { note: 'lane-ok' }, 'parent-session');
  message.laneSessionId = 'lane-session-42';
  await run();
  assert.equal(env.state.posts.length, 1);
  assert.equal(env.state.posts[0].url, '/api/sessions/lane-session-42/interactions/ir1');
  assert.deepEqual(env.state.posts[0].body, { action: 'accept', content: { note: 'lane-ok' } });
});

test('skip in a single MCP questionnaire cancels instead of accepting an empty form', async () => {
  const env = setup();
  const request = form({ q: { type: 'string', title: '选方案', enum: ['A', 'B'] } }, []);
  const { button } = fixture(env, request);
  await env.MH.actions['th-uq-skip'](button);
  assert.deepEqual(env.state.posts, [{ url: '/api/sessions/s1/interactions/ir1', body: { action: 'cancel', content: null } }]);
  assert.equal(request.action, 'cancel');
});

test('questionnaireFromInteraction converts Antigravity choice/Other elicitation into docked paginated stepper and rejects plain text forms', () => {
  const { MH } = setup();
  const plain = form({ note: { type: 'string' } });
  assert.equal(MH.msg.questionnaireFromInteraction(plain), null);

  const ask = {
    id: 'ir-q3',
    kind: 'mcpForm',
    origin: 'antigravity',
    status: 'pending',
    serverName: 'Antigravity',
    message: 'The agent has 2 questions.',
    requestedSchema: {
      type: 'object',
      properties: {
        q0: { type: 'string', title: '选方案？', enum: ['(Recommended) 方案 A', '方案 B'] },
        q0_other: { type: 'string', title: 'Other', description: 'Optional free-form answer to: 选方案？' },
        q1: { type: 'string', title: '脚本 `打开MH.cmd` 怎么处理？', enum: ['替换', '保留'] },
        q1_other: { type: 'string', title: 'Other', description: 'Optional free-form answer to: 脚本 `打开MH.cmd` 怎么处理？' },
      },
      required: [],
      additionalProperties: false,
    },
  };
  const qReq = MH.msg.questionnaireFromInteraction(ask);
  assert.ok(qReq);
  assert.equal(qReq.mode, 'interaction');
  assert.equal(qReq.questions.length, 2);
  assert.equal(qReq.questions[0].otherKey, 'q0_other');
  assert.equal(qReq.questions[1].otherKey, 'q1_other');

  const html = MH.msg.userInputCard(qReq, { status: 'streaming', engine: 'antigravity' }, { id: 's1' }, { docked: true });
  assert.match(html, /class="uq-card is-docked"/);
  assert.match(html, /data-uq-mode="interaction"/);
  assert.match(html, /data-uq-pager>1\/2<\/span>/);
  assert.match(html, /class="uq-rec">推荐<\/span><b>方案 A<\/b>/);
  assert.match(html, /class="uq-other-row"/);
  assert.match(html, /取消本次提问/);
});
