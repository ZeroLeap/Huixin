'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = (name) => fs.readFileSync(path.join(__dirname, '../v05/js', name), 'utf8');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

test('composer keeps ordinary sends in chat, retains on-demand queue controls and exposes uncertain receipts', async () => {
  const source = read('composer.js');
  const from = source.indexOf('    function queueReasonText(');
  const to = source.indexOf('    function renderAll(', from);
  assert.ok(from > 0 && to > from, 'queueReasonText and renderQueue must exist in composer.js');

  const queueEl = { hidden: true, innerHTML: '' };
  let session = { id: 's_busy', engine: 'pi', title: '测试会话', busy: true };
  let tasks = [
    {
      id: 't_q1',
      sessionId: 's_busy',
      status: 'queued',
      engine: 'pi',
      queueReason: { code: 'session-busy' },
      input: { text: '第一条排队消息', attachments: ['a_1'] },
    },
    {
      id: 't_q2',
      sessionId: 's_busy',
      status: 'queued',
      engine: 'codex',
      queueReason: { code: 'project-write' },
      input: { text: '第二条排队消息', attachments: [] },
    },
  ];
  const env = {
    thread: true,
    local: false,
    queueEl,
    esc,
    syncTopDockClass: () => {},
    getSession: () => session,
    MH: {
      engineName: (e) => ({ pi: 'Pi', codex: 'Codex' }[e] || e),
      tile: (e) => '<i data-tile="' + e + '"></i>',
      icon: (k) => '<i data-icon="' + k + '"></i>',
    },
    M: {
      sessionTasks: (sid) => tasks.filter((t) => t.sessionId === sid),
      queuedTasks: () => tasks.filter((t) => t.status === 'queued'),
    },
  };
  vm.runInNewContext(source.slice(from, to) + '\nthis.renderQueue = renderQueue; this.setQueuePanel = setQueuePanel; this.queueReasonText = queueReasonText; this.guideQueued = guideQueued; this.queueMenu = queueMenu;', env);

  let openedMenu;
  env.M.task = id => tasks.find(x => x.id === id);
  env.M.queueOf = sid => tasks.filter(x => x.sessionId === sid);
  env.MH.menu = { open: (_anchor, cfg) => { openedMenu = cfg; } };
  const item = (id, key) => {
    env.queueMenu({ dataset: { task: id } });
    return openedMenu.items.find(x => x.id === key);
  };
  env.st = { _pendingQueue: [{ originSessionId: session.id, text: '待提交草稿', files: [], refs: [] }] };
  env.M.composerQueueState = () => ({ list: tasks, showTray: true, hasActiveTurn: true,
    pendingPreview: { id: 'preview', text: '提交中草稿', attachments: [] } });
  env.renderQueue();
  assert.equal(queueEl.hidden, true);
  assert.equal(queueEl.innerHTML, '');
  tasks[1].steerDelivery = { state: 'unknown', requestId: 'check' };
  env.renderQueue();
  assert.match(queueEl.innerHTML, /data-cmp="queue-check"/);
  assert.doesNotMatch(queueEl.innerHTML, /第一条排队消息|待提交草稿|提交中草稿/);
  delete tasks[1].steerDelivery;
  env.renderQueue();
  assert.equal(queueEl.hidden, true);
  env.setQueuePanel(true);
  assert.doesNotMatch(queueEl.innerHTML, /待提交草稿|提交中草稿/);
  assert.match(queueEl.innerHTML, /data-cmp="queue-hide"/);
  delete env.M.composerQueueState;
  assert.equal(queueEl.hidden, false);
  assert.match(queueEl.innerHTML, /待处理消息/);
  assert.match(queueEl.innerHTML, /等当前这一轮完成后自动发送/);
  assert.match(queueEl.innerHTML, /第一条排队消息/);
  assert.match(queueEl.innerHTML, /第二条排队消息/);
  assert.match(queueEl.innerHTML, /data-cmp="queue-more" data-task="t_q1"/);
  assert.match(queueEl.innerHTML, /data-cmp="queue-cancel" data-task="t_q1"/);
  assert.doesNotMatch(queueEl.innerHTML, /data-cmp="queue-(?:guide|preempt)/);
  assert.equal(item('t_q1', 'preempt').title, '插队');
  assert.equal(item('t_q1', 'guide').disabled, true);
  assert.equal((queueEl.innerHTML.match(/draggable="true"/g) || []).length, 2);

  // When engine supports steering and turn is streaming, pure text row shows active 引导 + 插队 while non-steerable engine disables 引导
  env.M.sessionStatus = () => ({ key: 'running' });
  env.M.lastAgent = () => ({ turnId: 'turn-1', status: 'streaming', engine: 'codex' });
  env.M.canSteer = (e) => e === 'codex';
  env.renderQueue();
  assert.equal(item('t_q2', 'guide').disabled, false);
  assert.equal(item('t_q2', 'preempt').title, '插队');
  assert.equal(item('t_q1', 'guide').disabled, true);
  assert.match(queueEl.innerHTML, /data-cmp="queue-guide" data-guide-mode="native" data-task="t_q2"[^>]*>.*立即补充/);
  assert.doesNotMatch(queueEl.innerHTML, /data-cmp="queue-guide"[^>]*data-task="t_q1"/);

  // Queued messages with image/file/ref attachments render rich chips AND allow 引导 on steerable engines (Codex)
  tasks = [
    {
      id: 't_att_codex',
      sessionId: 's_busy',
      status: 'queued',
      engine: 'codex',
      queueReason: { code: 'session-busy' },
      input: { text: '两个定时任务功能', attachments: ['a_0123456789abcdef', 'a_fedcba9876543210'], references: ['a_fedcba9876543210'] },
      attachmentItems: [
        { id: 'a_0123456789abcdef', name: 'cron.png', kind: 'image', mime: 'image/png', bytes: 2048 },
        { id: 'a_fedcba9876543210', name: 'schedules.js', kind: 'text', bytes: 512, sourcePath: 'app/lib/schedules.js', isRef: true },
      ],
    },
  ];
  env.renderQueue();
  assert.equal(item('t_att_codex', 'guide').disabled, false, 'Codex queued item with attachments must enable 引导');
  assert.match(queueEl.innerHTML, /data-cmp="queue-preview-image" data-id="a_0123456789abcdef"/);
  assert.match(queueEl.innerHTML, /cron\.png/);
  assert.match(queueEl.innerHTML, /@schedules\.js/);

  // Non-steerable engine (Antigravity) with attachments enables universal checkpoint 引导 even without turnId!
  session = { id: 's_agy', engine: 'antigravity', title: 'AGY', busy: true };
  tasks = [{
    id: 't_agy_1', sessionId: 's_agy', status: 'queued', engine: 'antigravity',
    queueReason: { code: 'session-busy' },
    input: { text: '带图消息', attachments: ['a_0123456789abcdef'] },
    attachmentItems: [{ id: 'a_0123456789abcdef', name: 'image.png', kind: 'image', mime: 'image/png', bytes: 23552 }],
  }];
  env.MH.engineName = (e) => ({ antigravity: 'Antigravity', codex: 'Codex', pi: 'Pi', dsh: 'DeepSeek Harness' }[e] || e);
  env.M.lastAgent = () => ({ turnId: null, status: 'streaming', engine: 'antigravity' });
  env.M.canSteer = (e) => e === 'codex' || e === 'pi';
  env.imageProblem = () => '';
  env.setQueuePanel(true);
  assert.equal(item('t_agy_1', 'guide').title, '暂停改向');
  assert.equal(item('t_agy_1', 'guide').disabled, false);
  assert.match(item('t_agy_1', 'guide').desc, /暂停当前步骤.*附件/);
  assert.match(queueEl.innerHTML, /data-cmp="queue-guide" data-guide-mode="checkpoint" data-task="t_agy_1"[^>]*>.*立即补充/);

  // Clicking 引导 on Antigravity routes to M.guideQueued (checkpoint), not M.steerQueued
  const guideCalls = [];
  const toasts = [];
  env.MH.toast = message => toasts.push(message);
  env.M.task = (id) => tasks.find((x) => x.id === id);
  env.M.guideQueued = async (id) => { guideCalls.push(['checkpoint', id]); return { mode: 'checkpoint', stopped: true }; };
  env.M.steerQueued = async (id, turnId) => { guideCalls.push(['native', id, turnId]); return { task: { steerDelivery: { state: 'accepted' } } }; };
  await env.guideQueued('t_agy_1');
  assert.deepEqual(guideCalls, [['checkpoint', 't_agy_1']]);

  // Queue menu removes redundant 编辑消息 and 优先派发, keeping 撤回到输入框
  openedMenu = null;
  env.MH.menu = { open: (_anchor, cfg) => { openedMenu = cfg; } };
  env.MH.panel = { open: () => {} };
  env.M.task = (id) => tasks.find((x) => x.id === id);
  env.M.queueOf = (sid) => tasks.filter((x) => x.sessionId === sid);
  const qMenuStart = source.indexOf('    function queueMenu(');
  const qMenuEnd = source.indexOf('    async function moveQueue(', qMenuStart);
  vm.runInNewContext(source.slice(qMenuStart, qMenuEnd) + '\nthis.queueMenu = queueMenu;', env);
  env.queueMenu({ dataset: { task: 't_agy_1' } });
  const menuTitles = openedMenu.items.filter((x) => x && x.title).map((x) => x.title);
  assert.ok(menuTitles.includes('撤回到输入框'));
  assert.equal(menuTitles.includes('编辑消息'), false, '编辑消息 is redundant with 撤回到输入框');
  assert.equal(menuTitles.includes('优先派发'), false, '优先派发 is redundant with 插队');

  // Unsupported-image engine (DSH) or cross-engine item wraps disabled 引导 in hoverable tooltip span with exact reason
  session = { id: 's_dsh', engine: 'dsh', title: 'DSH', busy: true };
  tasks = [{
    id: 't_dsh_img', sessionId: 's_dsh', status: 'queued', engine: 'dsh',
    queueReason: { code: 'session-busy' },
    input: { text: '带图', attachments: ['a_0123456789abcdef'] },
    attachmentItems: [{ id: 'a_0123456789abcdef', name: 'image.png', kind: 'image', mime: 'image/png', bytes: 2048 }],
  }];
  env.M.lastAgent = () => ({ turnId: null, status: 'streaming', engine: 'dsh' });
  env.imageProblem = () => 'DeepSeek Harness 的当前后端未接通图片输入';
  env.setQueuePanel(true);
  assert.match(item('t_dsh_img', 'guide').desc, /DeepSeek Harness 的当前后端未接通图片输入/);
  assert.equal(item('t_dsh_img', 'guide').disabled, true);
  assert.doesNotMatch(queueEl.innerHTML, /data-cmp="queue-guide"/);

  // Pi queued item with image resolves piBinding sourceConnectionId/model for imageProblem and enables native 引导
  session = { id: 's_pi', engine: 'pi', title: 'Pi', busy: true, piBinding: { sourceConnectionId: 'src-pi', model: 'gpt-5-vision' } };
  tasks = [{
    id: 't_pi_img', sessionId: 's_pi', status: 'queued', engine: 'pi',
    queueReason: { code: 'session-busy' },
    input: { text: '看下这张截图', attachments: ['a_1111111111111111'] },
    attachmentItems: [{ id: 'a_1111111111111111', name: 'bug.png', kind: 'image', mime: 'image/png', bytes: 1024 }],
  }];
  env.M.lastAgent = () => ({ turnId: 'turn-pi', status: 'streaming', engine: 'pi' });
  env.imageProblem = (_target, model, sourceId) => (model === 'gpt-5-vision' && sourceId === 'src-pi' ? '' : 'missing binding');
  env.renderQueue();
  assert.equal(item('t_pi_img', 'guide').disabled, false, 'Pi queued image retains native steering with bound source');
  assert.equal(item('t_pi_img', 'guide').title, '引导');
  await env.guideQueued('t_pi_img');
  assert.deepEqual(guideCalls.at(-1), ['native', 't_pi_img', 'turn-pi']);
  assert.deepEqual(toasts, []);

  // Direct steerable() allows file/image attachments when engine supports steer and image input
  const steerFrom = source.indexOf('    function steerable()');
  const steerTo = source.indexOf('    /** 项目胶囊', steerFrom);
  const steerEnv = {
    thread: true,
    st: { target: { kind: 'agent', id: 'codex' }, files: [{ id: 'a_1', kind: 'image', name: 'x.png' }], refs: [], skillNames: [], mcpServerNames: [], model: null, mode: 'full', project: '/p' },
    getSession: () => ({ id: 's', project: '/p' }),
    M: { activeMessageTarget: () => ({ turnId: 't1', message: { turnId: 't1', status: 'streaming', engine: 'codex' } }), normPath: (p) => p },
    isImageAttachment: (f) => f.kind === 'image',
    imageProblem: () => '',
  };
  vm.runInNewContext(source.slice(steerFrom, steerTo) + '\nthis.steerable = steerable;', steerEnv);
  assert.equal(steerEnv.steerable().turnId, 't1');
  steerEnv.imageProblem = () => '不支持图片';
  assert.equal(steerEnv.steerable(), false);

  // Idle session with a single global_limit queued task stays quiet (shown as user bubble in chat)
  session = { id: 's_idle', engine: 'codex', title: '空闲会话', busy: false, messages: [] };
  tasks = [{ id: 't_idle_1', sessionId: 's_idle', status: 'queued', engine: 'codex', queueReason: 'global_limit', input: { text: '立即发送', attachments: [] } }];
  env.renderQueue();
  assert.equal(queueEl.hidden, true);
  assert.equal(queueEl.innerHTML, '');

  // Once queued tasks finish or are cancelled, the queue tray hides cleanly
  tasks = [];
  env.renderQueue();
  assert.equal(queueEl.hidden, true);
  assert.equal(queueEl.innerHTML, '');

  // Composer bottom-left '+' toolbar never injects a bulky '.cmp-queue-strip' / '条待发送' pill
  const barFrom = source.indexOf('    function renderBar()');
  const barTo = source.indexOf('    function paintBar(', barFrom);
  assert.ok(barFrom > 0 && barTo > barFrom, 'renderBar must exist in composer.js');
  const barSlice = source.slice(barFrom, barTo);
  assert.doesNotMatch(barSlice, /cmp-queue-strip|data-cmp-queue-strip|is-queue-trigger|条待发送/);
});

test('thread blocks use ordinary user rendering without a separate queued card', () => {
  const source = read('view-thread.js');
  assert.match(source, /MH\.msg\.userHtml\(m,\s*s,\s*note[,)]/);
  assert.doesNotMatch(source, /data-action="th-queue-edit"/);
  assert.doesNotMatch(source, /um-queued-bar|排队待发送/);
});

test('team space member form offers both project and full execution permissions', () => {
  const source = read('spaces.js');
  const from = source.indexOf('    function memberForm()');
  const to = source.indexOf('    const body = () =>', from);
  assert.ok(from > 0 && to > from);
  const env = {
    editingMember: {
      index: 0,
      data: {
        name: '小码',
        role: '实现',
        engine: 'codex',
        model: 'gpt-5.4',
        effort: 'medium',
        executionMode: 'project',
        color: 'blue',
        shape: 'circle',
        brief: '',
      },
    },
    esc,
    COLORS: ['blue'],
    SHAPES: [['circle', '圆形']],
    avatar: () => '<i></i>',
    modelChoices: () => [{ engine: 'codex', model: 'gpt-5.4', label: 'gpt-5.4' }],
    modelLabel: () => 'gpt-5.4',
    MH: {
      engineName: (e) => e,
      tile: () => '<i></i>',
      icon: () => '<i></i>',
      effortLabel: (e) => e,
      modeLabel: (k) => ({ project: '请求批准', full: '完全访问' }[k] || k),
    },
    M: {
      selectableModeOptions: () => ['project', 'full'],
      executionModes: () => ['read-only', 'project', 'full'],
      normalizeExecutionMode: (_e, m) => (m === 'full' ? 'full' : 'project'),
    },
  };
  vm.runInNewContext(source.slice(from, to) + '\nthis.memberForm = memberForm;', env);
  const html = env.memberForm();
  assert.match(html, /<option value="project" selected>请求批准<\/option>/);
  assert.match(html, /<option value="full">完全访问<\/option>/);
});
