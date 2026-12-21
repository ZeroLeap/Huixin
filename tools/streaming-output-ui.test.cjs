'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const read = name => fs.readFileSync(path.join(__dirname, '../v05/js', name), 'utf8');
function fixture(env = {}) {
  const MH = { esc: String, rich: String, icon: () => '', tile: () => '', sym: () => '',
    engineName: String, effortLabel: String, modeLabel: String, tokens: String, basename: String,
    model: { settings: {}, task: () => null, modelInfo: () => null, modelSource: () => null } };
  vm.runInNewContext(read('agent-view.js'), { window: { MH }, ...env });
  return MH;
}
const msg = (text, status = 'streaming', extra = {}) => ({ id: 'm', taskId: 't', engine: 'grok', status, text, ...extra });

test('first received text requests the next paint for each group member while later chunks stay coalesced', () => {
  const source = read('view-thread.js');
  const start = source.indexOf('  let rafQueued =');
  const end = source.indexOf('  /** 重绘一个块', start);
  assert.ok(start >= 0 && end > start);
  const first = { id: 'codex', role: 'agent', status: 'streaming', text: '' };
  const second = { id: 'antigravity', role: 'agent', status: 'streaming', text: '' };
  const session = { id: 'group', busy: true, messages: [first, second] };
  const cache = new Map();
  let now = 1000, frame = null, delay = null;
  const sandbox = { ctx: { id: session.id, cache }, HISTORY_BATCH: 100, M: { session: () => session },
    Date: { now: () => now }, requestAnimationFrame(fn) { frame = fn; },
    setTimeout(_fn, ms) { delay = ms; return 1; }, clearTimeout() { delay = null; },
    patch() { for (const m of session.messages) cache.set(m.id, { hasReplyText: !!m.text }); } };
  vm.runInNewContext(source.slice(start, end) + 'this.schedule = schedule;', sandbox);
  const paint = () => { assert.equal(typeof frame, 'function'); const f = frame; frame = null; f(); };
  sandbox.schedule(); paint();
  now++;
  sandbox.schedule(session); // A tool/queue-only notification just after the previous paint.
  assert.equal(delay, 63);
  first.text = '首';
  sandbox.schedule(session);
  assert.equal(delay, null);
  paint();
  now++;
  first.text += '段';
  sandbox.schedule(session);
  assert.equal(frame, null);
  assert.equal(delay, 63);
  second.text = '另一位成员的首段';
  sandbox.schedule(session);
  assert.equal(delay, null);
  paint();
});

test('old Codex account rejection offers a model change or the failed workflow instead of retrying the frozen model', () => {
  const MH = fixture();
  const task = { id: 't', input: { model: 'fixture-old' } };
  MH.model.task = () => task;
  const error = JSON.stringify({ status: 400, error: { code: 'model_not_found', subreason: 'model_not_in_accessible_catalog' } });
  const m = msg('', 'failed', { engine: 'codex', errorCode: 'UNKNOWN', error });
  const context = { session: { id: 's' }, ui: {} };
  const card = MH.msg.agentHtml(m, context);
  assert.match(card, /Codex 模型不可用/);
  assert.match(card, /fixture-old/);
  assert.match(card, /data-action="th-change-rejected-model"/);
  assert.doesNotMatch(card, /data-action="th-retry"/);
  task.workflowId = 'wf1';
  assert.match(MH.msg.agentHtml(m, context), /href="#\/teams\/run\/wf1"/);
  assert.doesNotMatch(MH.msg.agentHtml({ ...m, error: '{"error":{"code":"invalid_input"}}' }, context), /Codex 模型不可用/);
});

test('reply and workflow share one clock while visible and stop after navigation', async () => {
  const events = {}, timers = new Map();
  let id = 0, scans = 0, nodes = [];
  const document = {hidden:false, addEventListener:(key, fn)=>{ events[key] = fn; },
    querySelectorAll() { scans++; return nodes; }};
  const MH = fixture({document,
    setInterval() { throw new Error('elapsed clock must start on demand'); },
    setTimeout(fn) { timers.set(++id, fn); return id; },
    clearTimeout(key) { timers.delete(key); }
  });
  assert.equal(timers.size, 0);
  assert.equal(scans, 0);
  const since = Date.now() - 12000, m = msg('working', 'streaming', {startedAt:new Date(since).toISOString()});
  const render = () => MH.msg.agentHtml(m, {session:{id:'s'}, ui:{}});
  assert.match(render(), /data-live-since/);
  render();
  assert.equal(timers.size, 1);
  const thread = read('view-thread.js');
  const scope = {};
  vm.runInNewContext(thread.slice(thread.indexOf('  function statusClockHtml('), thread.indexOf('  function chainHtml('))
    + '\nglobalThis.clock = statusClockHtml;', scope);
  assert.match(scope.clock({startedAt:new Date(since).toISOString()}), new RegExp('data-th-clock data-live-since="' + since + '"'));
  assert.doesNotMatch(scope.clock({}), /data-live-since/);
  nodes = [{dataset:{liveSince: String(since)}, textContent:''}, {dataset:{liveSince:String(since), thClock:''}, textContent:''}];
  MH.msg.scheduleElapsedClock();
  assert.equal(timers.size, 1);
  document.hidden = true;
  events.visibilitychange();
  assert.equal(timers.size, 0);
  render();
  assert.equal(timers.size, 0);
  document.hidden = false;
  events.visibilitychange();
  assert.match(nodes[0].textContent, /已用时 \d+ 秒/);
  assert.match(nodes[1].textContent, /^\d\d:\d\d$/);
  assert.equal(timers.size, 1);
  nodes = [];
  const tick = timers.get(id);
  timers.delete(id);
  tick();
  assert.equal(timers.size, 0);
  MH.msg.scheduleElapsedClock();
  MH.msg.releaseElapsedClock();
  await Promise.resolve();
  assert.equal(timers.size, 0);
});

test('real consecutive live append frames gain tail motion by default without buffering source text', () => {
  const MH = fixture();
  const first = MH.msg.streamFrame(null, msg('first'), { painted: true });
  assert.equal(first.active, false);
  const next = MH.msg.streamFrame(first, msg('first second'), { painted: true });
  assert.equal(next.active, true); assert.equal(next.append, true);
  assert.equal(next.text, 'first second');
  const toolUpdate = MH.msg.streamFrame(next, msg('first second'), { painted: true });
  assert.equal(toolUpdate.active, true); assert.equal(toolUpdate.append, false);
});

test('mounting a live history snapshot never replays it, and final-only results never gain stream motion', () => {
  const MH = fixture();
  const history = MH.msg.streamFrame(null, msg('already received history'), { painted: false });
  assert.equal(history.active, false); assert.equal(history.append, false);
  const complete = MH.msg.streamFrame(history, msg('already received history plus final', 'completed'), { painted: true });
  assert.equal(complete.active, false); assert.equal(complete.text, 'already received history plus final');
  const onlyFinal = MH.msg.streamFrame(null, msg('single complete response', 'completed'), { painted: true });
  assert.equal(onlyFinal.active, false);
});

test('every ending state and reduced motion immediately preserve all received text with no effect', () => {
  const MH = fixture();
  const first = MH.msg.streamFrame(null, msg('old'), { painted: true });
  const live = MH.msg.streamFrame(first, msg('old appended'), { painted: true });
  for (const status of ['stopping', 'completed', 'interrupted', 'cancelled', 'failed']) {
    const end = MH.msg.streamFrame(live, msg('old appended complete tail 👋', status), { painted: true });
    assert.equal(end.text, 'old appended complete tail 👋'); assert.equal(end.active, false); assert.equal(end.append, false);
  }
  const reduced = MH.msg.streamFrame(live, msg('old appended complete tail'), { painted: true, reduced: true });
  assert.equal(reduced.text, 'old appended complete tail'); assert.equal(reduced.active, false);
});

test('replacement snapshots, changed task identity and terminal task metadata never animate historical text', () => {
  const MH = fixture();
  const old = MH.msg.streamFrame(null, msg('before'), { painted: true });
  assert.equal(MH.msg.streamFrame(old, msg('replacement'), { painted: true }).active, false);
  assert.equal(MH.msg.streamFrame(old, msg('before appended', 'streaming', { taskId: 'different' }), { painted: true }).active, false);
  assert.equal(MH.msg.streamFrame(old, msg('before appended'), { painted: true, task: { status: 'completed' } }).active, false);
  assert.equal(MH.msg.streamFrame(old, msg('before appended', 'streaming', { approvals: [{ status: 'pending' }] }), { painted: true }).active, false);
});

test('renderer keeps complete Markdown text, tools and approvals independent of the visual stream marker', () => {
  const MH = fixture();
  const m = msg('**complete** body\n\n```js\nconst x = 1;\n```');
  const live = MH.msg.agentHtml(m, { session: { id: 's' }, ui: {}, streamActive: true });
  assert.match(live, /am-text is-streaming/); assert.match(live, /const x = 1/);
  const ended = MH.msg.agentHtml({ ...m, status: 'completed' }, { session: { id: 's' }, ui: {}, streamActive: true });
  assert.doesNotMatch(ended, /am-text is-streaming/); assert.match(ended, /const x = 1/);
  const history = MH.msg.agentHtml(m, { session: { id: 's' }, ui: {} });
  assert.doesNotMatch(history, /am-text is-streaming/);
});

test('agentHtml renders thinking chain, rich Pi command/read/edit summary, and live/completed timestamps below message', () => {
  const MH = fixture();
  MH.duration = ms => Math.round(ms / 1000) + ' 秒';
  const running = msg('', 'streaming', {
    engine: 'pi',
    startedAt: new Date(Date.now() - 15000).toISOString(),
    execution: {
      thoughts: [{ id: 't1', text: 'Inspecting Pi tool calls and thinking chain' }],
      items: [
        { id: 'i1', type: 'read', title: 'app/lib/turn-view.js', locations: [{ path: 'app/lib/turn-view.js' }], status: 'completed' },
        { id: 'i2', type: 'commandExecution', command: 'node --test app/tests/dual-engine-core.test.js', status: 'running' }
      ]
    }
  });
  const liveHtml = MH.msg.agentHtml(running, { session: { id: 's' }, ui: {} });
  assert.match(liveHtml, /am-thought am-fold is-open is-live/);
  assert.match(liveHtml, /Inspecting Pi tool calls and thinking chain/);
  assert.match(liveHtml, /运行 1 条命令 · 读取 1 个文件/);
  assert.match(liveHtml, /am-live-dur" data-live-since="/);
  assert.match(liveHtml, /已用时 /);

  const completed = {
    ...running,
    status: 'completed',
    text: 'All done.',
    finishedAt: new Date().toISOString()
  };
  const doneHtml = MH.msg.agentHtml(completed, { session: { id: 's' }, ui: {} });
  assert.match(doneHtml, /思考过程/);
  assert.match(doneHtml, /am-fold-sum">Inspecting Pi tool calls and thinking chain/);
  assert.match(doneHtml, /用时 15 秒/);
});

test('empty streaming reply shows quiet deliveryStage indicator without violating quiet-start words and updates signature', () => {
  const MH = fixture();
  MH.duration = ms => Math.round(ms / 1000) + ' 秒';
  const base = { id: 'm1', role: 'agent', engine: 'codex', status: 'streaming', text: '', startedAt: new Date(Date.now() - 4000).toISOString(), execution: { items: [], thoughts: [] } };
  const prep = { ...base, deliveryState: 'preparing' };
  const acc = { ...base, deliveryState: 'accepted' };
  const prepHtml = MH.msg.agentHtml(prep, { session: { id: 's' }, ui: {} });
  const accHtml = MH.msg.agentHtml(acc, { session: { id: 's' }, ui: {} });
  assert.match(prepHtml, /连接引擎中/);
  const resume = { ...prep, preparationPhase: '恢复 Codex 会话' };
  const resumeHtml = MH.msg.agentHtml(resume, { session: { id: 's' }, ui: {} });
  assert.match(resumeHtml, /恢复 Codex 会话/);
  assert.doesNotMatch(resumeHtml, /连接引擎中/);
  assert.notEqual(MH.msg.sig(prep), MH.msg.sig(resume));
  assert.match(accHtml, /引擎处理中/);
  assert.doesNotMatch(prepHtml + accHtml, /等待响应|正在思考|am-live-sec|class="am-live /);
  assert.notEqual(MH.msg.sig(prep), MH.msg.sig(acc));
  const withText = MH.msg.agentHtml({ ...acc, text: 'hello' }, { session: { id: 's' }, ui: {} });
  assert.doesNotMatch(withText, /引擎处理中/);
});

test('engine output supersedes handshake labels even for hidden thoughts or snapshots without message.text', () => {
  const MH = fixture();
  MH.promptTokens = () => null;
  const render = extra => MH.msg.agentHtml(msg('', 'streaming', { startedAt:'2026-01-01T00:00:00Z', deliveryState:'preparing', ...extra }), {session:{id:'s'}, ui:{}});
  const privateThought = render({ showThoughts:false, execution:{ activity:[{id:'th', type:'thought', sequence:1, text:'SYNTHETIC_PRIVATE'}] } });
  assert.doesNotMatch(privateThought,/连接引擎中|引擎处理中|SYNTHETIC_PRIVATE/);
  assert.match(privateThought,/data-live-since/);
  const partial = render({ execution:{ partialText:'SYNTHETIC_ANSWER' } });
  assert.match(partial,/SYNTHETIC_ANSWER/);
  assert.doesNotMatch(partial,/连接引擎中|引擎处理中/);
  assert.doesNotMatch(render({ usage:{outputTokens:1} }),/连接引擎中|引擎处理中/);
  assert.match(render({turnId:'confirmed-turn'}),/引擎处理中/);
});

test('group placeholders, settled tasks and old rounds do not start clocks while concurrent live members retain theirs', () => {
  const MH = fixture();
  const tasks = new Map();
  MH.model.task = id => tasks.get(id);
  const session = { id:'parent', busy:true, groupChat:{ roundId:'new', status:'active' } };
  const start = '2026-01-01T00:00:00Z';
  const message = (id, round, extra={}) => msg('', 'streaming', {id, taskId:id, laneSessionId:'lane-'+id,
    laneMessageId:'source-'+id, groupTurn:{roundId:round}, deliveryState:'preparing', startedAt:start, ...extra});
  const render = m => MH.msg.agentHtml(m,{session,ui:{}});
  const prior = message('old','old');
  assert.match(render(prior),/运行状态待核对/);
  assert.doesNotMatch(render(prior),/data-live-since|连接引擎中|用时/);
  tasks.set('old',{status:'completed', startedAt:start, finishedAt:'2026-01-01T00:00:19Z'});
  assert.match(render(prior),/用时 19 秒/);
  assert.doesNotMatch(render(prior),/data-live-since|连接引擎中|运行状态待核对/);
  const pending = message('next','new',{laneMessageId:null});
  assert.match(render(pending),/等待成员启动/);
  assert.doesNotMatch(render(pending),/用时/);
  tasks.set('next',{status:'queued'});
  assert.match(render(pending),/排队中/);
  assert.doesNotMatch(render(pending),/data-live-since|连接引擎中|用时/);
  tasks.set('next',{status:'completed', finishedAt:'2026-01-01T00:00:29Z'});
  assert.match(render(pending),/任务已完成，尚无回复记录/);
  assert.doesNotMatch(render(pending),/用时/);
  tasks.set('next',{status:'completed', startedAt:start, finishedAt:'2026-01-01T00:00:29Z'});
  assert.match(render(pending),/用时 29 秒/);
  for (const id of ['one','two']) {
    tasks.set(id,{status:'running'});
    assert.match(render(message(id,'new')),/data-live-since/);
  }
  assert.equal(prior.status,'streaming');
});

test('stripMemberBrief collapses duplicated briefs and handles image-only messages cleanly', () => {
  const MH = fixture();
  MH.spaces = { byId: () => ({ id: 'sp1', members: [{ id: 'm1', brief: 'BRIEF_TEXT' }] }) };
  const s = { id: 's1', spaceId: 'sp1' };
  assert.equal(MH.msg.stripMemberBrief('BRIEF_TEXT\n\nBRIEF_TEXT\n\n你好', s), '你好');
  assert.equal(MH.msg.stripMemberBrief('BRIEF_TEXT\n\n', s), '');
});
