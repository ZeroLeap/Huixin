'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.resolve(__dirname, '..');
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function setup() {
  const state = { toasts: [], posts: [], refreshes: 0 };
  const M = {
    settings: {}, modelInfo: () => null, task: () => null, isLiveMessage: (m) => !!m && (m.status === 'streaming' || m.status === 'stopping'),
    session: () => state.session,
    refreshSessions: async () => { state.refreshes++; },
  };
  const MH = { model: M, esc, actions: {}, views: {}, icon: () => '<i></i>', sym: () => '<i></i>', engineName: (x) => x,
    tile: () => '', tokens: String, duration: String, basename: (x) => x, rich: esc, toast: (message) => state.toasts.push(message),
    api: { post: async (url, body) => { state.posts.push({ url, body: JSON.parse(JSON.stringify(body)) }); } },
  };
  const context = vm.createContext({ window: { MH }, document: { activeElement: null }, CSS: { escape: (s) => s }, console,
    setTimeout, clearTimeout, setInterval, clearInterval, requestAnimationFrame: () => {}, Map, Set });
  vm.runInContext(fs.readFileSync(path.join(root, 'v05/js/agent-view.js'), 'utf8'), context);
  // Tests inject the private mounted context only; shipped scripts have no test hooks.
  const thread = fs.readFileSync(path.join(root, 'v05/js/view-thread.js'), 'utf8').replace('let ctx = null;', 'let ctx = null; window.setTestContext = (value) => { ctx = value; };');
  vm.runInContext(thread, context);
  return { state, MH, M, context };
}

function request(id = 'r1') {
  return { id, status: 'pending', isBlocking: true, questions: [{ id: 'q1', header: '方向', question: '选择方向', options: [{ label: 'A', description: '方案 A' }, { label: 'B' }], isOther: true }] };
}

function cardFor(req, sid = 's1') {
  const attrs = new Map();
  const error = { hidden: true, textContent: '' };
  const fields = req.questions.map((q) => {
    const optType = q.multiSelect === true ? 'checkbox' : 'radio';
    const controls = (q.options || []).map((o, i) => ({ type: optType, value: o.label, checked: false, disabled: false, dataset: { uqControl: q.id + ':option:' + i }, focus() { this.focused = true; } }));
    if (!(q.options || []).length || q.isOther) controls.push({ type: q.isSecret ? 'password' : 'text', value: '', disabled: false, dataset: { uqControl: q.id + ':text' },
      focus() { this.focused = true; }, setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end; } });
    return { id: q.id, controls, querySelector(sel) {
      if (sel === '.uq-free') return controls.find((c) => c.type !== 'radio' && c.type !== 'checkbox') || null;
      if (sel === 'input[type="radio"]:checked') return controls.find((c) => c.type === 'radio' && c.checked) || null;
      if (sel === 'input') return controls[0];
      return null;
    }, querySelectorAll(sel) {
      if (sel === 'input[type="checkbox"]:checked') return controls.filter((c) => c.type === 'checkbox' && c.checked);
      return [];
    } };
  });
  const all = fields.flatMap((x) => x.controls);
  const card = {
    dataset: { sid, request: req.id, uqCard: sid + ':' + req.id }, fields, all, error,
    getAttribute: (name) => attrs.get(name), setAttribute: (name, value) => attrs.set(name, value), removeAttribute: (name) => attrs.delete(name),
    querySelector(sel) {
      if (sel === '.uq-error') return error;
      if (sel.startsWith('[data-uq-question=')) return fields.find((f) => '[data-uq-question="' + f.id + '"]' === sel) || null;
      if (sel.startsWith('[data-uq-control=')) return all.find((c) => '[data-uq-control="' + c.dataset.uqControl + '"]' === sel) || null;
      return null;
    },
    querySelectorAll(sel) { if (sel === 'input, button' || sel === 'input, select, textarea, button') return all.concat(button); if (sel === 'input' || sel === '[data-uq-control]') return all; return []; },
  };
  const button = { disabled: false, dataset: { action: 'th-user-input-submit', request: req.id }, closest: () => card };
  card.button = button;
  all.forEach((c) => { c.closest = () => card; });
  return card;
}

function mountFixture(env, req = request(), sid = 's1') {
  const card = cardFor(req, sid);
  const message = { id: 'm1', role: 'agent', engine: 'codex', status: 'streaming', userInputs: [req] };
  env.state.session = { id: sid, messages: [message] };
  const mounted = { id: sid, list: { querySelector: (sel) => sel === '[data-uq-card="' + card.dataset.uqCard + '"]' && req.status === 'pending' ? card : null } };
  env.context.window.setTestContext(mounted);
  return { card, message, mounted };
}

test('renders real questions without automatic selection or answer echo, escaping request content', () => {
  const { MH } = setup();
  const r = request();
  r.questions.push({ id: 'secret', header: '<script>', question: '密码', isSecret: true, options: null });
  r.answers = { secret: { answers: ['DO-NOT-RENDER'] } };
  const html = MH.msg.userInputCard(r, { status: 'streaming', engine: 'codex' }, { id: 's1' });
  assert.match(html, /type="password"/);
  assert.match(html, /&lt;script&gt;/);
  assert.match(html, /type="radio"/);
  assert.doesNotMatch(html, /checked|DO-NOT-RENDER|允许一次/);
  const ended = MH.msg.userInputCard({ ...r, status: 'answered' }, { status: 'streaming' }, { id: 's1' });
  assert.match(ended, /已提交补充信息/);
  assert.doesNotMatch(ended, /input|DO-NOT-RENDER/);
});

test('expired, stopped and completed requests cannot expose submit controls', () => {
  const { MH } = setup();
  for (const [status, messageStatus] of [['expired', 'streaming'], ['pending', 'stopping'], ['pending', 'completed']]) {
    const html = MH.msg.userInputCard({ ...request(), status }, { status: messageStatus }, { id: 's1' });
    assert.match(html, /已失效/);
    assert.doesNotMatch(html, /th-user-input-submit/);
  }
});

test('message signature includes resolved user requests and native agent status changes', () => {
  const { MH } = setup();
  const m = { status: 'completed', userInputs: [request()], execution: { items: [{ collaboration: { agentsStates: { child: { status: 'running' } } } }] } };
  const a = MH.msg.sig(m);
  m.userInputs[0].status = 'answered';
  const b = MH.msg.sig(m);
  m.execution.items[0].collaboration.agentsStates.child.status = 'completed';
  assert.notEqual(a, b);
  assert.notEqual(b, MH.msg.sig(m));
});

test('native collaboration renders read-only member states without Relay session links or inferred completion', () => {
  const { MH } = setup();
  const item = { id: 'i1', type: 'collabAgentToolCall', status: 'completed', collaboration: { source: 'codex-native', tool: 'spawnAgent',
    receiverThreadIds: ['native-child'], agentsStates: { 'native-child': { status: 'running', message: '<unsafe>' } }, statesTruncated: true } };
  const html = MH.msg.agentHtml({ id: 'm1', engine: 'codex', status: 'streaming', execution: { items: [item] } }, { session: { id: 's1' }, ui: { 'm1:it:i1': true } });
  assert.match(html, /Codex 原生协作成员/);
  assert.match(html, /native-child/);
  assert.match(html, /运行中/);
  assert.match(html, /&lt;unsafe&gt;/);
  assert.match(html, /仅显示部分状态/);
  assert.doesNotMatch(html, /#\/task\/native-child|data-action=".*(?:interrupt|close|resume).*"/);
});

test('submit validates all answers and does not make an API request for incomplete forms', async () => {
  const env = setup();
  const { card } = mountFixture(env);
  await env.MH.actions['th-user-input-submit'](card.button);
  assert.equal(env.state.posts.length, 0);
  assert.match(card.error.textContent, /所有问题/);
  assert.equal(card.all[0].focused, true);
});

test('submit uses structured answers and explicit custom text, acknowledges success without echo', async () => {
  const env = setup();
  const req = request();
  req.questions.push({ id: 'secret', question: '密文', isSecret: true });
  const { card } = mountFixture(env, req);
  card.all[0].checked = true;
  card.fields[0].controls.at(-1).value = '我的答案';
  card.fields[1].controls[0].value = '  temporary-secret  ';
  await env.MH.actions['th-user-input-submit'](card.button);
  assert.deepEqual(env.state.posts, [{ url: '/api/sessions/s1/user-inputs/r1', body: { answers: { q1: { answers: ['我的答案'] }, secret: { answers: ['  temporary-secret  '] } } } }]);
  assert.equal(card.fields[1].controls[0].value, '');
  assert.equal(req.status, 'answered');
  assert.equal(req.answers, undefined);
  assert.equal(env.state.refreshes, 1);
  assert.ok(env.state.toasts.includes('已提交回答'));
});

test('skip cancels the whole required RPC once and never sends pending selections or secrets', async () => {
  const env = setup();
  const req = request();
  req.questions.push({ id: 'secret', question: '私密内容', isSecret: true });
  const { card, message } = mountFixture(env, req);
  const html = env.MH.msg.userInputCard(req, message, env.state.session);
  assert.match(html, /跳过整组/);
  card.all[0].checked = true;
  card.all.at(-1).value = 'synthetic-private-answer';
  const posted = env.MH.api.post;
  let release;
  env.MH.api.post = async (url, body) => {
    await posted(url, body);
    await new Promise(resolve => { release = resolve; });
  };
  const skipping = env.MH.actions['th-uq-skip'](card.button);
  await env.MH.actions['th-uq-close'](card.button);
  await env.MH.actions['th-user-input-submit'](card.button);
  assert.deepEqual(env.state.posts, [{ url: '/api/sessions/s1/user-inputs/r1', body: { action: 'cancel' } }]);
  release();
  await skipping;
  assert.equal(card.all.at(-1).value, '');
  assert.equal(req.status, 'expired');
  assert.match(env.MH.msg.userInputCard(req, message, env.state.session), /已取消本次提问/);
});

test('conflicting cancellation reloads the current question body and does not claim success', async () => {
  const env = setup();
  const { card } = mountFixture(env);
  const hydrated = [];
  env.M.hydrateSession = async (sid, opts) => hydrated.push([sid, opts.force]);
  env.MH.api.post = async () => { throw Object.assign(new Error('已处理'), { status: 409 }); };
  await env.MH.actions['th-uq-close'](card.button);
  assert.deepEqual(hydrated, [['s1', true]]);
  assert.equal(card.dataset.uqUnavailable, 'true');
  assert.equal(env.state.toasts.length, 0);
});

test('a slow submit is guarded against duplicate clicks', async () => {
  const env = setup();
  const { card } = mountFixture(env);
  card.all[0].checked = true;
  let release;
  let calls = 0;
  env.MH.api.post = async () => { calls++; await new Promise((resolve) => { release = resolve; }); };
  const first = env.MH.actions['th-user-input-submit'](card.button);
  await env.MH.actions['th-user-input-submit'](card.button);
  assert.equal(calls, 1);
  assert.equal(card.getAttribute('aria-busy'), 'true');
  assert.equal(card.button.disabled, true);
  release();
  await first;
});

test('network failure preserves answers and allows retry without pretending success', async () => {
  const env = setup();
  const req = request();
  const { card } = mountFixture(env, req);
  card.fields[0].controls.at(-1).value = '保留这个答案';
  env.MH.api.post = async () => { throw Object.assign(new Error('服务连接失败'), { status: 0 }); };
  await env.MH.actions['th-user-input-submit'](card.button);
  assert.equal(req.status, 'pending');
  assert.equal(card.fields[0].controls.at(-1).value, '保留这个答案');
  assert.equal(card.button.disabled, false);
  assert.match(card.error.textContent, /连接失败/);
  assert.equal(env.state.toasts.length, 0);
});

test('409 disables stale controls and refreshes rather than resubmitting', async () => {
  const env = setup();
  const { card } = mountFixture(env);
  card.all[0].checked = true;
  env.MH.api.post = async () => { throw Object.assign(new Error('已处理'), { status: 409 }); };
  await env.MH.actions['th-user-input-submit'](card.button);
  assert.equal(card.dataset.uqUnavailable, 'true');
  assert.equal(card.button.disabled, true);
  assert.equal(env.state.refreshes, 1);
  assert.match(card.error.textContent, /已处理或失效/);
  await env.MH.actions['th-user-input-submit'](card.button);
  assert.equal(env.state.refreshes, 1);
});

test('refresh failure after accepted response remains submitted', async () => {
  const env = setup();
  const req = request();
  const { card } = mountFixture(env, req);
  card.all[1].checked = true;
  env.M.refreshSessions = async () => { throw new Error('离线'); };
  await env.MH.actions['th-user-input-submit'](card.button);
  assert.equal(req.status, 'answered');
  assert.ok(env.state.toasts.some((x) => /回答已提交，状态暂未刷新/.test(x)));
});

test('late response cannot change the controls of another mounted session', async () => {
  const env = setup();
  const { card } = mountFixture(env);
  card.all[0].checked = true;
  let reject;
  env.MH.api.post = () => new Promise((_, no) => { reject = no; });
  const pending = env.MH.actions['th-user-input-submit'](card.button);
  const other = mountFixture(env, request('r2'), 's2');
  reject(Object.assign(new Error('断线'), { status: 0 }));
  await pending;
  assert.equal(other.card.error.textContent, '');
  assert.equal(other.card.button.disabled, false);
});

test('stream redraw restores only the same request controls and preserves in-flight state', () => {
  const env = setup();
  const req = request();
  const old = cardFor(req);
  const text = old.all.at(-1);
  text.value = 'draft'; text.selectionStart = 2; text.selectionEnd = 3;
  old.all[1].checked = true;
  old.setAttribute('aria-busy', 'true');
  env.context.document.activeElement = text;
  const block = { contains: () => true, querySelectorAll: (sel) => sel === '[data-uq-card]' ? [old] : [] };
  const saved = env.MH.msg.captureState(block);
  const next = cardFor(req);
  const other = cardFor(request('r2'));
  const freshBlock = { querySelectorAll: () => [], querySelector: (sel) => {
    if (sel === '[data-uq-card="s1:r1"]') return next;
    return null;
  } };
  env.MH.msg.restoreState(freshBlock, saved);
  assert.equal(next.all.at(-1).value, 'draft');
  assert.equal(next.all.at(-1).selectionStart, 2);
  assert.equal(next.all[1].checked, true);
  assert.equal(next.button.disabled, true);
  assert.equal(other.all.at(-1).value, '');
});

test('multiSelect questions render checkboxes and submit combined checked options plus custom write-in', async () => {
  const env = setup();
  const req = {
    id: 'r-multi',
    status: 'pending',
    isBlocking: true,
    questions: [{
      id: 'scope',
      header: '范围确认',
      question: '本次需要覆盖哪些模块？',
      multiSelect: true,
      isOther: true,
      options: [
        { label: '前端卡片 (Recommended)', description: '支持单选与多选' },
        { label: '后端校验' },
        { label: '提示词引导' },
      ],
    }],
  };
  const html = env.MH.msg.userInputCard(req, { status: 'streaming', engine: 'pi' }, { id: 's1' });
  assert.match(html, /type="checkbox"/);
  assert.match(html, /可多选/);
  assert.doesNotMatch(html, /type="radio"/);

  const { card } = mountFixture(env, req, 's1');
  await env.MH.actions['th-user-input-submit'](card.button);
  assert.equal(env.state.posts.length, 0);
  assert.match(card.error.textContent, /请回答所有问题/);

  card.all[0].checked = true;
  card.all[2].checked = true;
  card.all[3].value = '自定义补充项';
  await env.MH.actions['th-user-input-submit'](card.button);
  assert.equal(env.state.posts.length, 1);
  assert.deepEqual(env.state.posts[0].body, {
    answers: {
      scope: { answers: ['前端卡片 (Recommended)', '提示词引导', '自定义补充项'] },
    },
  });
});

test('multi-question card renders numbered pagination, recommended badges, inline Other, and stops completed ask_question spinners', () => {
  const { MH } = setup();
  const req = {
    id: 'r-two',
    status: 'pending',
    isBlocking: true,
    questions: [
      { id: 'q1', header: '场景', question: '这次交互体验测试中，你最想模拟哪种使用场景?', isOther: true, options: [{ label: '(Recommended) 技术开发与代码协作' }, { label: '方案头脑风暴与架构设计' }] },
      { id: 'q2', header: '风格', question: '你平时希望助手在回复时具备哪些风格特点?', isOther: true, options: [{ label: '(Recommended) 简洁直给，少废话' }, { label: '附带代码示例或对比表格' }] },
    ],
  };
  const html = MH.msg.userInputCard(req, { status: 'streaming', engine: 'codex' }, { id: 's1' }, { docked: true });
  assert.match(html, /class="uq-card is-docked"/);
  assert.match(html, /data-uq-pager>1\/2<\/span>/);
  assert.match(html, /data-action="th-uq-prev"[^>]*disabled/);
  assert.match(html, /data-action="th-uq-next"/);
  assert.match(html, /data-action="th-uq-skip"/);
  assert.match(html, /class="uq-rec">推荐<\/span><b>技术开发与代码协作<\/b>/);
  assert.match(html, /value="\(Recommended\) 技术开发与代码协作"/);
  assert.match(html, /class="uq-other-row"/);

  // Completed turn with an in_progress Run ask_question tool must not spin forever
  const completedMsg = {
    id: 'm-agy',
    role: 'agent',
    engine: 'antigravity',
    status: 'completed',
    text: '这次交互体验测试中，你最想模拟哪种使用场景?\n\n- [1] (Recommended) 技术开发与代码协作\n- [2] 方案头脑风暴与架构设计\n\n你平时希望助手在回复时具备哪些风格特点?\n\n- [1] (Recommended) 简洁直给，少废话\n- [2] 附带代码示例或对比表格',
    execution: { items: [{ id: 'tc1', type: 'other', title: 'Run ask_question', status: 'in_progress' }] },
  };
  const msgHtml = MH.msg.agentHtml(completedMsg, { session: { id: 's1' }, ui: { 'm-agy:process': true } });
  assert.doesNotMatch(msgHtml, /class="spinner spinner-sm"/);

  // Antigravity ask_question extraction parses both questions and ignores plain messages without ask_question tool
  const extracted = MH.msg.extractAcpAskQuestionRequest(completedMsg);
  assert.ok(extracted);
  assert.equal(extracted.mode, 'reply');
  assert.equal(extracted.questions.length, 2);
  assert.equal(extracted.questions[0].options[0].label, '(Recommended) 技术开发与代码协作');
  assert.equal(extracted.questions[1].options[1].label, '附带代码示例或对比表格');
  const plainMsg = { id: 'm-plain', role: 'agent', engine: 'antigravity', status: 'completed', text: completedMsg.text, execution: { items: [] } };
  assert.equal(MH.msg.extractAcpAskQuestionRequest(plainMsg), null);
});

for (const outcome of ['accepted', 'rejected', 'closed', 'unknown', 'late-ack', 'stale', 'replaced', 'no-turn', 'refresh-turn']) {
  test('Codex async question: ' + outcome + ' keeps the original lane and never replays an uncertain answer', async () => {
    const env = setup();
    const { M, MH, state } = env;
    const req = request('codex-ask:m1:prompt');
    const { card, message, mounted } = mountFixture(env, req);
    delete message.userInputs;
    Object.assign(message, { memberId: 'a', laneSessionId: 'lane-a', turnId: 'turn', taskId: 'task-a',
      asyncQuestions: req.questions, asyncQuestionItemId: 'prompt' });
    state.session.groupLanes = { a: 'lane-a', b: 'lane-b' };
    state.session.memberId = 'b';
    state.session.messages.push({ role: 'agent', id: 'm2', memberId: 'b', status: 'streaming' });
    mounted.ui = {};
    if (outcome === 'stale') message.asyncQuestionItemId = 'replacement';
    if (outcome === 'replaced') state.session.groupLanes.a = 'new-lane';
    if (outcome === 'no-turn' || outcome === 'refresh-turn') {
      delete message.turnId;
      M.hydrateSession = async () => {
        if (outcome === 'refresh-turn') message.turnId = 'turn';
        return state.session;
      };
    }
    const steers = [], sends = [];
    M.steer = async (sid, text, turn, extra) => {
      steers.push({ sid, text, turn, ...extra });
      if (!['accepted', 'refresh-turn'].includes(outcome)) throw Object.assign(new Error('模拟回执'), {
        deliveryState: outcome === 'late-ack' ? 'accepted' : outcome === 'closed' ? 'rejected' : outcome, fallback: 'queue',
        body: { code: outcome === 'closed' ? 'STEER_TURN_CLOSED' : 'STEER_REJECTED' },
      });
    };
    M.send = async (sid, body) => sends.push({ sid, ...body });
    card.fields[0].controls[1].checked = true;
    await MH.actions['th-user-input-submit'](card.button);
    assert.equal(state.posts.length, 0);
    if (outcome === 'stale' || outcome === 'replaced' || outcome === 'no-turn') {
      assert.equal(steers.length + sends.length, 0);
      assert.equal(card.error.hidden, false);
      return;
    }
    assert.deepEqual(steers, [{ sid: 's1', text: 'B', turn: 'turn', memberId: 'a', laneSessionId: 'lane-a', expectedTaskId: 'task-a',
      expectedReplyId: 'm1', expectedQuestionItemId: 'prompt' }]);
    assert.equal(sends.length, outcome === 'closed' ? 1 : 0);
    if (sends.length) {
      assert.equal(sends[0].memberId, 'a');
      assert.equal(sends[0].allowAutoMention, false);
      assert.equal(sends[0].keepDraft, true);
      assert.equal(sends[0].attachments.length, 0);
    }
    assert.equal(!!mounted.ui['uqAnswered:' + req.id], !['unknown', 'rejected'].includes(outcome));
    if (outcome === 'unknown' || outcome === 'rejected') {
      assert.equal(card.error.hidden, false);
      assert.equal(card.fields[0].controls[1].checked, true);
      assert.equal(state.toasts.length, 0);
    }
    if (outcome === 'closed') assert.match(state.toasts[0], /下一轮/);
    if (outcome === 'accepted') assert.match(state.toasts[0], /当前轮次/);
  });
}

test('reply-mode ask_question card sends formatted answers via M.send with keepDraft:true', async () => {
  const env = setup();
  const sent = [];
  env.M.send = async (sid, body) => { sent.push({ sid, body }); return { task: { id: 't1' } }; };
  const req = {
    id: 'acp-ask:m-agy',
    mode: 'reply',
    status: 'pending',
    isBlocking: true,
    questions: [
      { id: 'q_1', question: '场景？', isOther: true, options: [{ label: '代码协作' }, { label: '头脑风暴' }] },
      { id: 'q_2', question: '风格？', isOther: true, options: [{ label: '简洁直给' }, { label: '带示例' }] },
    ],
  };
  const card = cardFor(req, 's1');
  const message = { id: 'm-agy', role: 'agent', engine: 'antigravity', status: 'completed', text: '', execution: { items: [{ id: 'tc1', title: 'Run ask_question', status: 'completed', askQuestions: req.questions }] } };
  env.state.session = { id: 's1', engine: 'antigravity', model: 'gemini-4-neon', executionMode: 'full', messages: [message] };
  env.context.window.setTestContext({ id: 's1', ui: {}, dockActive: { session: env.state.session, message, request: req }, dock: { querySelector: () => card }, list: { querySelector: () => null } });
  card.fields[0].controls[0].checked = true;
  card.fields[1].controls[1].checked = true;
  await env.MH.actions['th-user-input-submit'](card.button);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].sid, 's1');
  assert.equal(sent[0].body.engine, 'antigravity');
  assert.equal(sent[0].body.keepDraft, true);
  assert.match(sent[0].body.text, /1\. 场景？\n回答：代码协作/);
  assert.match(sent[0].body.text, /2\. 风格？\n回答：带示例/);
});

test('extractAcpAskQuestionRequest ignores normal tool summaries mentioning ask_question and never swallows multi-paragraph reports', () => {
  const { MH } = setup();
  const reportText = [
    '### 本次改动文件',
    '- [view-thread.js](file:///D:/Project/view-thread.js) 修复提交问题。',
    '',
    '---',
    '',
    '刷新页面即可生效。确认以下默认方案：',
    '1. **文件夹与程序名**：改为彗心。',
    '2. **改名边界**：保留本机数据。',
    '3. **根目录脚本**：替换启动脚本。',
  ].join('\n');
  const falseToolMsg = {
    id: 'm-report',
    role: 'agent',
    engine: 'antigravity',
    status: 'completed',
    text: reportText,
    execution: {
      items: [
        { id: 'c1', type: 'execute', title: 'Run ask_question regression test', summary: 'test ask_question passed' },
        { id: 'c2', type: 'edit', title: 'Edit agent-view.js', summary: 'updated ask_question parser' },
      ],
    },
  };
  assert.equal(MH.msg.extractAcpAskQuestionRequest(falseToolMsg), null);

  // Even if an earlier elicitation/interaction request already existed on this turn, never fabricate a second reply card
  const withInteractionMsg = {
    id: 'm-ir',
    role: 'agent',
    engine: 'antigravity',
    status: 'completed',
    text: '你要选哪个？\n\n- [1] 方案 A\n- [2] 方案 B',
    interactionRequests: [{ id: 'ir1', kind: 'mcpForm', status: 'answered', action: 'accept' }],
    execution: { items: [{ id: 'tc1', type: 'other', title: 'Run ask_question', status: 'completed' }] },
  };
  assert.equal(MH.msg.extractAcpAskQuestionRequest(withInteractionMsg), null);

  // parseAskQuestionMarkdown resets paragraphs across blank lines and never glues preceding report sections into the prompt
  const parsed = MH.msg.parseAskQuestionMarkdown('前面是很长的改动说明。\n\n你更倾向哪一种方案？\n\n- [1] 方案 A\n- [2] 方案 B');
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].question, '你更倾向哪一种方案？');
});
