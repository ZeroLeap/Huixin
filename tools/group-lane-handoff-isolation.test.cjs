'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { chromium } = require('./node_modules/playwright-core');

const chrome = process.env.MH_CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const web = path.resolve(__dirname, '../v05');
const origin = 'http://mh.invalid';

function loadViewThreadUnitEnv({ tasks = [], space = null, composerQueueState = null, sessions = {} } = {}) {
  const source = fs.readFileSync(path.join(web, 'js/view-thread.js'), 'utf8');
  const taskMap = new Map(tasks.map((t) => [t.id, t]));
  const userCalls = [];
  const handoffCalls = [];
  const agentCalls = [];

  const M = {
    threadMessages: (s) => (s && Array.isArray(s.messages) ? s.messages : []),
    nativeTranscript: () => null,
    nativeTranscriptSources: () => [],
    isLiveMessage: (m) => Boolean(m && (m.status === 'streaming' || m.status === 'stopping')),
    isRunningStatus: (st) => st === 'running' || st === 'streaming' || st === 'starting',
    task: (id) => taskMap.get(id) || null,
    session: (id) => sessions[id] || null,
    sessionTasks: (sid) => tasks.filter((t) => t.sessionId === sid || (sessions[sid]?.groupLanes && Object.values(sessions[sid].groupLanes).includes(t.sessionId))),
    queueOf: (sid) => {
      const lanes = sessions[sid]?.groupLanes ? Object.values(sessions[sid].groupLanes) : [];
      const scope = new Set([sid, ...lanes]);
      return tasks.filter((t) => t && t.status === 'queued' && !t.workflowId && scope.has(t.sessionId));
    },
    composerQueueState: (s) => {
      if (typeof composerQueueState === 'function') return composerQueueState(s);
      if (composerQueueState) return composerQueueState;
      const queued = M.queueOf(s.id);
      return {
        list: queued,
        sessionTasks: M.sessionTasks(s.id),
        hasActiveTurn: Boolean(s.busy),
        showTray: queued.length > 0 && Boolean(s.busy),
        queuedTaskIds: new Set(queued.map((t) => t.id)),
        pendingPreview: null,
      };
    },
    workflow: () => null,
    workflowProgress: () => null,
    sessionWorkflows: () => [],
    canSteer: (engine) => engine === 'codex',
    queueSteerBlocked: () => false,
    sessionStatus: (s) => ({ key: s && s.busy ? 'running' : 'idle' }),
    pendingApprovals: () => [],
    childrenOf: () => [],
  };

  const MH = {
    model: M,
    esc: (v) => String(v ?? ''),
    icon: (k) => '<i data-ic="' + k + '"></i>',
    tile: (e) => '<i data-tile="' + e + '"></i>',
    on: () => () => {},
    actions: {},
    views: {},
    state: { panel: { open: false } },
    engineName: (e) => ({ codex: 'Codex', antigravity: 'Antigravity' }[e] || e),
    spaces: {
      byId: (id) => (space && space.id === id ? space : null),
      member: (sp, id) => (sp && Array.isArray(sp.members) ? sp.members.find((m) => m.id === id) || null : null),
    },
    msg: {
      dayKey: () => '2026-12-18',
      dayLabel: () => '今天 10:00',
      dayHtml: () => '<div>day</div>',
      sig: (m) => `${m.id}:${m.status}:${(m.text || '').length}`,
      userHtml: (m, s, note, replyId, offerRestore, ui, queuedAction) => {
        userCalls.push({ id: m.id, text: m.text, note, queuedAction });
        return `<div class="um" data-id="${m.id}" data-note="${note || ''}"></div>`;
      },
      groupHandoffHtml: (m, agent, s, opts) => {
        handoffCalls.push({ id: m.id, agentId: agent ? agent.id : null, opts: opts || null });
        return `<div class="relay is-group-handoff${opts?.queued ? ' is-queued' : ''}"></div>`;
      },
      agentHtml: (m) => {
        agentCalls.push({ id: m.id, memberId: m.memberId, status: m.status });
        return `<div class="am" data-id="${m.id}"></div>`;
      },
    },
  };

  const windowObj = { MH };
  const instrumented = source.replace(
    /\}\)\(\);\s*$/,
    'window.__thUnit = { filterMessagesForMember, waitingTaskOf, blocks, queuedTaskMemberId };})();'
  );
  vm.runInNewContext(instrumented, { window: windowObj, document: {}, MH, console }, { filename: 'view-thread.js' });
  return {
    unit: windowObj.__thUnit,
    userCalls,
    handoffCalls,
    agentCalls,
    resetCalls: () => { userCalls.length = 0; handoffCalls.length = 0; agentCalls.length = 0; },
  };
}

function makeScreenshot2Scenario() {
  const project = 'C:/synthetic/handoff-isolation';
  const now = Date.now();
  const space = {
    id: 'sp-handoff',
    name: '画面审校小组',
    color: '#c06035',
    revision: 1,
    folders: [project],
    mode: 'free',
    members: [
      { id: 'm_codex', name: 'Codex', role: '总控', engine: 'codex', model: 'gpt-5.4', color: '#3b76f6', shape: 'circle' },
      { id: 'm_agy', name: 'Antigravity', role: '审美总监干活', engine: 'antigravity', model: 'gemini-3.1-pro-preview', color: '#c06035', shape: 'squircle' },
    ],
  };

  const handoffTurn = {
    roundId: 'round-codex',
    seq: 2,
    kind: 'handoff',
    fromMemberId: 'm_codex',
    fromMemberName: 'Codex',
    targetMemberId: 'm_agy',
    sourceTaskId: 't_codex_run',
    triggerUserMessageId: 'u_codex_direct',
    allowAutoMention: true,
  };

  const messages = [
    {
      id: 'u_bc',
      role: 'user',
      text: '全体同步检查当前画面与逻辑进展',
      groupRoundId: 'round-bc',
      groupTargetMode: 'all',
      createdAt: new Date(now - 180000).toISOString(),
    },
    {
      id: 'a_codex_bc',
      role: 'agent',
      engine: 'codex',
      model: 'gpt-5.4',
      memberId: 'm_codex',
      laneSessionId: 'lane-codex',
      memberSnapshot: { memberId: 'm_codex', name: 'Codex', role: '总控', engine: 'codex' },
      groupTurn: { roundId: 'round-bc', seq: 1, kind: 'broadcast', triggerUserMessageId: 'u_bc' },
      status: 'completed',
      startedAt: new Date(now - 175000).toISOString(),
      finishedAt: new Date(now - 160000).toISOString(),
      createdAt: new Date(now - 175000).toISOString(),
      text: '总控这边逻辑层状态正常。',
    },
    {
      id: 'a_agy_bc',
      role: 'agent',
      engine: 'antigravity',
      model: 'gemini-3.1-pro-preview',
      memberId: 'm_agy',
      laneSessionId: 'lane-agy',
      memberSnapshot: { memberId: 'm_agy', name: 'Antigravity', role: '审美总监干活', engine: 'antigravity' },
      groupTurn: { roundId: 'round-bc', seq: 2, kind: 'broadcast', triggerUserMessageId: 'u_bc' },
      status: 'completed',
      startedAt: new Date(now - 174000).toISOString(),
      finishedAt: new Date(now - 158000).toISOString(),
      createdAt: new Date(now - 174000).toISOString(),
      text: '审美总监已收到，准备开始首轮画面巡检。',
    },
    {
      id: 'u_agy_active',
      role: 'user',
      text: '先独立把场景光照和材质做一轮精修',
      groupRoundId: 'round-agy-active',
      taskId: 't_agy_active',
      createdAt: new Date(now - 120000).toISOString(),
    },
    {
      id: 'a_agy_active',
      role: 'agent',
      engine: 'antigravity',
      model: 'gemini-3.1-pro-preview',
      memberId: 'm_agy',
      laneSessionId: 'lane-agy',
      taskId: 't_agy_active',
      memberSnapshot: { memberId: 'm_agy', name: 'Antigravity', role: '审美总监干活', engine: 'antigravity' },
      groupTurn: { roundId: 'round-agy-active', seq: 1, kind: 'initial', directSingle: true, triggerUserMessageId: 'u_agy_active' },
      status: 'streaming',
      deliveryState: 'accepted',
      startedAt: new Date(now - 115000).toISOString(),
      createdAt: new Date(now - 115000).toISOString(),
      text: '正在精修主场景光照与地面材质过渡…',
    },
    // Real backend parent user bubbles carry groupRoundId + taskId, with NO memberId or groupTargetMode.
    {
      id: 'u_codex_direct',
      role: 'user',
      text: '你也注意画面如果有问题和Gemini反馈',
      groupRoundId: 'round-codex',
      taskId: 't_codex_run',
      createdAt: new Date(now - 30000).toISOString(),
    },
    {
      id: 'a_codex_1',
      role: 'agent',
      engine: 'codex',
      model: 'gpt-5.4',
      memberId: 'm_codex',
      laneSessionId: 'lane-codex',
      taskId: 't_codex_run',
      memberSnapshot: { memberId: 'm_codex', name: 'Codex', role: '总控', engine: 'codex' },
      groupTurn: { roundId: 'round-codex', seq: 1, kind: 'initial', directSingle: true, triggerUserMessageId: 'u_codex_direct' },
      status: 'completed',
      startedAt: new Date(now - 28000).toISOString(),
      finishedAt: new Date(now - 12000).toISOString(),
      createdAt: new Date(now - 28000).toISOString(),
      text: '收到，我同步交给 @Antigravity 一起盯住画面异常并及时向 Gemini 反馈。',
    },
    {
      id: 'm_handoff_chip',
      role: 'user',
      kind: 'group_turn',
      taskId: 't_handoff_q',
      groupTurn: { ...handoffTurn },
      text: 'Codex 交给 Antigravity',
      status: 'completed',
      createdAt: new Date(now - 11000).toISOString(),
    },
    {
      id: 'a_handoff_q',
      role: 'agent',
      engine: 'antigravity',
      model: 'gemini-3.1-pro-preview',
      memberId: 'm_agy',
      laneSessionId: 'lane-agy',
      laneMessageId: null,
      taskId: 't_handoff_q',
      memberSnapshot: { memberId: 'm_agy', name: 'Antigravity', role: '审美总监干活', engine: 'antigravity' },
      groupTurn: { ...handoffTurn },
      deliveryState: 'queued',
      status: 'streaming',
      startedAt: null,
      createdAt: new Date(now - 10500).toISOString(),
      text: '',
    },
  ];

  const parentSession = {
    id: 'grp-screenshot2',
    title: '画面与总控协作',
    spaceId: space.id,
    project,
    memberId: 'm_codex',
    engine: 'codex',
    groupTargetMode: 'single',
    busy: true,
    rev: 10,
    groupLanes: { m_codex: 'lane-codex', m_agy: 'lane-agy' },
    messages,
  };

  const laneCodex = {
    id: 'lane-codex',
    parentSessionId: parentSession.id,
    spaceId: space.id,
    project,
    memberId: 'm_codex',
    engine: 'codex',
    busy: false,
    groupLane: { parentSessionId: parentSession.id, memberId: 'm_codex' },
    messages: [],
  };

  const laneAgy = {
    id: 'lane-agy',
    parentSessionId: parentSession.id,
    spaceId: space.id,
    project,
    memberId: 'm_agy',
    engine: 'antigravity',
    busy: true,
    groupLane: { parentSessionId: parentSession.id, memberId: 'm_agy' },
    messages: [],
  };

  const tasks = [
    {
      id: 't_agy_active',
      sessionId: 'lane-agy',
      memberId: 'm_agy',
      status: 'running',
      engine: 'antigravity',
      input: {
        text: '先独立把场景光照和材质做一轮精修',
        engine: 'antigravity',
        memberId: 'm_agy',
        groupTurn: { roundId: 'round-agy-active', seq: 1, kind: 'initial', directSingle: true, triggerUserMessageId: 'u_agy_active' },
      },
    },
    {
      id: 't_codex_run',
      sessionId: 'lane-codex',
      memberId: 'm_codex',
      status: 'completed',
      engine: 'codex',
      input: {
        text: '你也注意画面如果有问题和Gemini反馈',
        engine: 'codex',
        memberId: 'm_codex',
        groupTurn: { roundId: 'round-codex', seq: 1, kind: 'initial', directSingle: true, triggerUserMessageId: 'u_codex_direct' },
      },
    },
    {
      id: 't_handoff_q',
      sessionId: 'lane-agy',
      memberId: 'm_agy',
      status: 'queued',
      engine: 'antigravity',
      queueReason: { code: 'session-busy' },
      groupTurn: { ...handoffTurn },
      input: {
        text: 'Codex 交给你的任务：\n一起盯住画面异常并及时向 Gemini 反馈。',
        engine: 'antigravity',
        memberId: 'm_agy',
        groupTurn: { ...handoffTurn },
      },
    },
  ];

  const sessions = {
    [parentSession.id]: parentSession,
    'lane-codex': laneCodex,
    'lane-agy': laneAgy,
  };

  return { project, space, parentSession, sessions, tasks, handoffTurn, now };
}

test('unit: filterMessagesForMember isolates direct-single prompt from handoff target lane while keeping handoff chip, reply, and broadcasts', () => {
  const { space, parentSession, sessions, tasks } = makeScreenshot2Scenario();
  const { unit } = loadViewThreadUnitEnv({ tasks, space, sessions });

  const codexMsgs = unit.filterMessagesForMember(parentSession, space, parentSession.messages, 'm_codex');
  const agyMsgs = unit.filterMessagesForMember(parentSession, space, parentSession.messages, 'm_agy');

  assert.deepEqual(
    codexMsgs.map((m) => m.id),
    ['u_bc', 'a_codex_bc', 'u_codex_direct', 'a_codex_1'],
    'Codex lane must show broadcast + its own direct prompt/reply, without Antigravity tasks or handoff chip'
  );
  assert.deepEqual(
    agyMsgs.map((m) => m.id),
    ['u_bc', 'a_agy_bc', 'u_agy_active', 'a_agy_active', 'm_handoff_chip', 'a_handoff_q'],
    'Antigravity lane must exclude Codex direct-single prompt while keeping broadcast, its own turn, handoff chip, and handoff placeholder'
  );

  // Once the handoff finishes and Antigravity has a completed reply, Codex direct prompt still must not leak in.
  const completedMsgs = parentSession.messages.map((m) => (
    m.id === 'a_handoff_q' ? { ...m, status: 'completed', deliveryState: 'accepted', text: '已接力复查画面并同步 Gemini。' } : m
  ));
  const agyAfter = unit.filterMessagesForMember(parentSession, space, completedMsgs, 'm_agy');
  assert.equal(agyAfter.some((m) => m.id === 'u_codex_direct'), false);
  assert.equal(agyAfter.some((m) => m.id === 'm_handoff_chip'), true);
  assert.equal(agyAfter.some((m) => m.id === 'a_handoff_q'), true);

  // A handoff agent turn without triggerUserMessageId/roundId must never adopt an unrelated lastUser bubble.
  const looseMsgs = [
    { id: 'u_unrelated', role: 'user', text: '随便聊一句', groupTargetMode: 'single' },
    { id: 'a_loose_handoff', role: 'agent', memberId: 'm_agy', engine: 'antigravity', groupTurn: { kind: 'handoff', fromMemberId: 'm_codex', targetMemberId: 'm_agy' }, status: 'completed', text: '接力完成' },
  ];
  const agyLoose = unit.filterMessagesForMember(parentSession, space, looseMsgs, 'm_agy');
  assert.deepEqual(agyLoose.map((m) => m.id), ['a_loose_handoff']);
});

test('unit: filterMessagesForMember tail-sliced handoff does not leak Codex prompt into Antigravity lane even without Codex initial reply', () => {
  const { space, parentSession, sessions, tasks, handoffTurn } = makeScreenshot2Scenario();
  const { unit } = loadViewThreadUnitEnv({ tasks, space, sessions });

  // Variant 1: Codex initial agent turn (a_codex_1) is sliced off, leaving user bubble + handoff chip + handoff placeholder.
  const slicedFull = parentSession.messages.filter((m) => m.id !== 'a_codex_1');
  assert.equal(
    unit.filterMessagesForMember(parentSession, space, slicedFull, 'm_agy').some((m) => m.id === 'u_codex_direct'),
    false,
    'tail-sliced handoff must exclude u_codex_direct from Antigravity lane'
  );
  assert.equal(
    unit.filterMessagesForMember(parentSession, space, slicedFull, 'm_agy').some((m) => m.id === 'm_handoff_chip'),
    true,
    'tail-sliced Antigravity lane must keep handoff chip'
  );
  assert.equal(
    unit.filterMessagesForMember(parentSession, space, slicedFull, 'm_codex').some((m) => m.id === 'u_codex_direct'),
    true,
    'tail-sliced Codex lane must still keep its own u_codex_direct'
  );

  // Variant 2: Only user bubble + Antigravity handoff agent message (no handoff chip).
  const slicedAgentOnly = [
    parentSession.messages.find((m) => m.id === 'u_codex_direct'),
    parentSession.messages.find((m) => m.id === 'a_handoff_q'),
  ];
  assert.deepEqual(
    unit.filterMessagesForMember(parentSession, space, slicedAgentOnly, 'm_agy').map((m) => m.id),
    ['a_handoff_q']
  );

  // Variant 3: Only user bubble + handoff chip (no agent placeholder).
  const slicedChipOnly = [
    parentSession.messages.find((m) => m.id === 'u_codex_direct'),
    parentSession.messages.find((m) => m.id === 'm_handoff_chip'),
  ];
  assert.deepEqual(
    unit.filterMessagesForMember(parentSession, space, slicedChipOnly, 'm_agy').map((m) => m.id),
    ['m_handoff_chip']
  );

  // Variant 4: If user prompt WAS explicitly addressed to Antigravity (all / mentionAll / mentionedMemberIds / memberId / own non-handoff turn),
  // a handoff in the same round must NOT hide it from Antigravity.
  for (const patch of [
    { groupTargetMode: 'all' },
    { mentionAll: true },
    { mentionedMemberIds: ['m_agy'] },
    { memberId: 'm_agy' },
  ]) {
    const addressedMsgs = [
      { id: 'u_addr', role: 'user', text: '请一起看', groupRoundId: 'r-addr', ...patch },
      { id: 'a_addr_ho', role: 'agent', memberId: 'm_agy', engine: 'antigravity', groupTurn: { ...handoffTurn, roundId: 'r-addr', triggerUserMessageId: 'u_addr' }, status: 'completed', text: '收到' },
    ];
    assert.deepEqual(
      unit.filterMessagesForMember(parentSession, space, addressedMsgs, 'm_agy').map((m) => m.id),
      ['u_addr', 'a_addr_ho'],
      `explicitly addressed user bubble (${JSON.stringify(patch)}) must stay visible in Antigravity lane`
    );
  }

  // Variant 5: Broadcast round without groupTargetMode on user bubble (real backend shape) + same-round handoff keeps user bubble in Antigravity lane via its own broadcast turn.
  const bcWithHandoff = [
    { id: 'u_bc_plain', role: 'user', text: '广播任务', groupRoundId: 'r-bc-ho' },
    { id: 'a_cdx_bc', role: 'agent', memberId: 'm_codex', engine: 'codex', groupTurn: { kind: 'broadcast', roundId: 'r-bc-ho', triggerUserMessageId: 'u_bc_plain' }, status: 'completed', text: 'codex ok' },
    { id: 'a_agy_bc2', role: 'agent', memberId: 'm_agy', engine: 'antigravity', groupTurn: { kind: 'broadcast', roundId: 'r-bc-ho', triggerUserMessageId: 'u_bc_plain' }, status: 'completed', text: 'agy ok' },
    { id: 'a_agy_ho', role: 'agent', memberId: 'm_agy', engine: 'antigravity', groupTurn: { ...handoffTurn, roundId: 'r-bc-ho', triggerUserMessageId: 'u_bc_plain' }, status: 'completed', text: 'agy handoff ok' },
  ];
  assert.equal(
    unit.filterMessagesForMember(parentSession, space, bcWithHandoff, 'm_agy').some((m) => m.id === 'u_bc_plain'),
    true
  );
});

test('unit: waitingTaskOf ignores handoff tasks for ordinary user prompts and matches real direct queued user messages', () => {
  const { space, parentSession, sessions, tasks } = makeScreenshot2Scenario();
  const uDirectAgy = {
    id: 'u_agy_q2',
    role: 'user',
    text: '请顺便核对角色阴影细节',
    groupRoundId: 'round-agy-q2',
    taskId: 't_agy_q2',
  };
  const directQueuedTask = {
    id: 't_agy_q2',
    sessionId: 'lane-agy',
    memberId: 'm_agy',
    status: 'queued',
    engine: 'antigravity',
    queueReason: { code: 'session-busy' },
    input: {
      text: '请顺便核对角色阴影细节',
      engine: 'antigravity',
      memberId: 'm_agy',
      groupTurn: { roundId: 'round-agy-q2', seq: 1, kind: 'initial', directSingle: true, triggerUserMessageId: 'u_agy_q2' },
    },
  };
  // Also test a handoff task that carries groupTurn only on top-level t.groupTurn (not inside t.input).
  const topLevelHandoffTask = {
    id: 't_handoff_top',
    sessionId: 'lane-agy',
    memberId: 'm_agy',
    status: 'queued',
    engine: 'antigravity',
    queueReason: { code: 'session-busy' },
    groupTurn: { roundId: 'round-codex', kind: 'handoff', fromMemberId: 'm_codex', targetMemberId: 'm_agy', triggerUserMessageId: 'u_codex_direct' },
    input: { text: 'top-level handoff' },
  };
  const { unit } = loadViewThreadUnitEnv({
    tasks: [...tasks, directQueuedTask, topLevelHandoffTask],
    space,
    sessions,
  });

  const uCodexDirect = parentSession.messages.find((m) => m.id === 'u_codex_direct');
  const mHandoffChip = parentSession.messages.find((m) => m.id === 'm_handoff_chip');

  assert.equal(unit.waitingTaskOf(uCodexDirect, parentSession, 'm_agy'), null, 'ordinary user bubble must never match queued handoff in Antigravity lane');
  assert.equal(unit.waitingTaskOf(uCodexDirect, parentSession, 'm_codex'), null);
  assert.equal(unit.waitingTaskOf(uCodexDirect, parentSession, null), null, 'ordinary user bubble must never match queued handoff in unified view');

  assert.equal(unit.waitingTaskOf(uDirectAgy, parentSession, 'm_agy')?.id, 't_agy_q2', 'real direct queued message must match in Antigravity lane');
  assert.equal(unit.waitingTaskOf(uDirectAgy, parentSession, 'm_codex'), null, 'direct queued message for Antigravity must not match in Codex lane');
  assert.equal(unit.waitingTaskOf(uDirectAgy, parentSession, null)?.id, 't_agy_q2');

  assert.equal(unit.waitingTaskOf(mHandoffChip, parentSession, 'm_agy')?.id, 't_handoff_q', 'group_turn handoff chip may still resolve its queued handoff task');
});

test('unit: blocks() never marks direct-single user prompt as waiting (showTray=false, showTray=true, tail-sliced) while keeping queued handoff chip', () => {
  const { space, parentSession, sessions, tasks } = makeScreenshot2Scenario();

  for (const showTray of [false, true]) {
    const env = loadViewThreadUnitEnv({
      tasks,
      space,
      sessions,
      composerQueueState: () => ({
        list: [tasks[2]],
        sessionTasks: tasks,
        hasActiveTurn: true,
        showTray,
        queuedTaskIds: new Set(['t_handoff_q']),
        pendingPreview: null,
      }),
    });

    const renderAll = (msgs, memberFilter) => {
      env.resetCalls();
      const list = env.unit.blocks(parentSession, {}, msgs, null, memberFilter);
      for (const b of list) b.html();
      return {
        keys: list.map((b) => b.key),
        users: env.userCalls.slice(),
        handoffs: env.handoffCalls.slice(),
      };
    };

    // Unified view
    const unified = renderAll(parentSession.messages, null);
    const codexUserUnified = unified.users.find((u) => u.id === 'u_codex_direct');
    assert.ok(codexUserUnified, `showTray=${showTray}: unified view must render u_codex_direct`);
    assert.equal(codexUserUnified.note, '', `showTray=${showTray}: u_codex_direct must have no waiting note in unified view`);
    assert.equal(codexUserUnified.queuedAction, null, `showTray=${showTray}: u_codex_direct must have no queuedAction in unified view`);
    assert.equal(unified.handoffs.length, 1);
    assert.equal(unified.handoffs[0].opts?.queued, true, `showTray=${showTray}: handoff chip must be marked queued`);

    // Codex lane
    const codexLane = renderAll(parentSession.messages, 'm_codex');
    const codexUserLane = codexLane.users.find((u) => u.id === 'u_codex_direct');
    assert.ok(codexUserLane);
    assert.equal(codexUserLane.note, '');
    assert.equal(codexUserLane.queuedAction, null);
    assert.equal(codexLane.handoffs.length, 0);

    // Antigravity lane
    const agyLane = renderAll(parentSession.messages, 'm_agy');
    assert.equal(agyLane.users.some((u) => u.id === 'u_codex_direct'), false);
    assert.equal(agyLane.users.every((u) => u.note === '' && u.queuedAction === null), true);
    assert.equal(agyLane.handoffs.length, 1);
    assert.equal(agyLane.handoffs[0].opts?.queued, true);

    // Tail-sliced unified view (a_codex_1 missing): u_codex_direct must STILL stay visible with no waiting bar
    const tailSlicedMsgs = parentSession.messages.filter((m) => m.id !== 'a_codex_1');
    const tailUnified = renderAll(tailSlicedMsgs, null);
    const codexUserTail = tailUnified.users.find((u) => u.id === 'u_codex_direct');
    assert.ok(codexUserTail, `showTray=${showTray}: tail-sliced unified view must not fold u_codex_direct`);
    assert.equal(codexUserTail.note, '');
    assert.equal(codexUserTail.queuedAction, null);
    assert.equal(tailUnified.handoffs[0]?.opts?.queued, true);
  }

  // Real direct queued user message to busy Antigravity still gets 待处理 · 本轮结束后处理 + queuedAction in Antigravity lane only
  const uAgyQ2 = { id: 'u_agy_q2', role: 'user', text: '请顺便核对角色阴影细节', groupRoundId: 'round-agy-q2', taskId: 't_agy_q2' };
  const aAgyQ2 = {
    id: 'a_agy_q2', role: 'agent', engine: 'antigravity', memberId: 'm_agy', laneSessionId: 'lane-agy',
    laneMessageId: null, taskId: 't_agy_q2', status: 'streaming', deliveryState: 'queued', startedAt: null, text: '',
    groupTurn: { roundId: 'round-agy-q2', seq: 1, kind: 'initial', directSingle: true, triggerUserMessageId: 'u_agy_q2' },
  };
  const tAgyQ2 = {
    id: 't_agy_q2', sessionId: 'lane-agy', memberId: 'm_agy', status: 'queued', engine: 'antigravity',
    queueReason: { code: 'session-busy' },
    input: { text: '请顺便核对角色阴影细节', engine: 'antigravity', memberId: 'm_agy', groupTurn: aAgyQ2.groupTurn },
  };
  const msgsWithDirectQ = [...parentSession.messages, uAgyQ2, aAgyQ2];
  const envDirect = loadViewThreadUnitEnv({
    tasks: [...tasks, tAgyQ2],
    space,
    sessions,
  });
  const agyDirectBlocks = envDirect.unit.blocks(parentSession, {}, msgsWithDirectQ, null, 'm_agy');
  for (const b of agyDirectBlocks) b.html();
  const agyDirectUser = envDirect.userCalls.find((u) => u.id === 'u_agy_q2');
  assert.ok(agyDirectUser);
  assert.equal(agyDirectUser.note, '待处理 · 本轮结束后处理');
  assert.equal(agyDirectUser.queuedAction?.taskId, 't_agy_q2');
  assert.equal(agyDirectUser.queuedAction?.guideMode, 'checkpoint');
  assert.equal(agyDirectUser.queuedAction?.canRecall, true);
  assert.equal(envDirect.userCalls.some((u) => u.id === 'u_codex_direct'), false);
});

test('E2E (real Chrome): Screenshot 2 side-by-side lanes + unified view + direct queued regression + broadcast + tail-sliced regression', {
  timeout: 60000,
  skip: !fs.existsSync(chrome) && 'Chrome unavailable',
}, async (t) => {
  const base = makeScreenshot2Scenario();
  const { project, space, now } = base;

  const engines = {
    codex: { id: 'codex', found: true, enabled: true, protocol: 'codex', capabilities: { executionModes: ['full', 'project'], canSteer: true } },
    antigravity: { id: 'antigravity', found: true, enabled: true, protocol: 'acp', capabilities: { executionModes: ['full', 'project'], canSteer: false } },
  };

  // Session 2: same Screenshot 2 state PLUS a real 2nd direct queued user message to busy Antigravity.
  const directQMessages = [
    ...base.parentSession.messages,
    {
      id: 'u_agy_q2',
      role: 'user',
      text: '请顺便核对角色阴影细节',
      groupRoundId: 'round-agy-q2',
      taskId: 't_agy_q2',
      createdAt: new Date(now - 4000).toISOString(),
    },
    {
      id: 'a_agy_q2',
      role: 'agent',
      engine: 'antigravity',
      model: 'gemini-3.1-pro-preview',
      memberId: 'm_agy',
      laneSessionId: 'lane-agy-2',
      laneMessageId: null,
      taskId: 't_agy_q2',
      memberSnapshot: { memberId: 'm_agy', name: 'Antigravity', role: '审美总监干活', engine: 'antigravity' },
      groupTurn: { roundId: 'round-agy-q2', seq: 1, kind: 'initial', directSingle: true, triggerUserMessageId: 'u_agy_q2' },
      deliveryState: 'queued',
      status: 'streaming',
      startedAt: null,
      createdAt: new Date(now - 3500).toISOString(),
      text: '',
    },
  ].map((m) => (m.laneSessionId === 'lane-codex' ? { ...m, laneSessionId: 'lane-codex-2' } : m.laneSessionId === 'lane-agy' ? { ...m, laneSessionId: 'lane-agy-2' } : m));

  // Session 3: tail-sliced variant where Codex's initial agent reply a_codex_1 is missing from the slice.
  const tailSlicedMessages = base.parentSession.messages
    .filter((m) => m.id !== 'a_codex_1')
    .map((m) => (m.laneSessionId === 'lane-codex' ? { ...m, laneSessionId: 'lane-codex-3' } : m.laneSessionId === 'lane-agy' ? { ...m, laneSessionId: 'lane-agy-3' } : m));

  const sessions = {
    ...base.sessions,
    'grp-direct-q': {
      ...base.parentSession,
      id: 'grp-direct-q',
      title: '直接排队与接力共存',
      groupLanes: { m_codex: 'lane-codex-2', m_agy: 'lane-agy-2' },
      messages: directQMessages,
    },
    'lane-codex-2': { ...base.sessions['lane-codex'], id: 'lane-codex-2', parentSessionId: 'grp-direct-q', groupLane: { parentSessionId: 'grp-direct-q', memberId: 'm_codex' } },
    'lane-agy-2': { ...base.sessions['lane-agy'], id: 'lane-agy-2', parentSessionId: 'grp-direct-q', groupLane: { parentSessionId: 'grp-direct-q', memberId: 'm_agy' } },
    'grp-tail-sliced': {
      ...base.parentSession,
      id: 'grp-tail-sliced',
      title: '尾部分片接力隔离',
      groupLanes: { m_codex: 'lane-codex-3', m_agy: 'lane-agy-3' },
      messages: tailSlicedMessages,
    },
    'lane-codex-3': { ...base.sessions['lane-codex'], id: 'lane-codex-3', parentSessionId: 'grp-tail-sliced', groupLane: { parentSessionId: 'grp-tail-sliced', memberId: 'm_codex' } },
    'lane-agy-3': { ...base.sessions['lane-agy'], id: 'lane-agy-3', parentSessionId: 'grp-tail-sliced', groupLane: { parentSessionId: 'grp-tail-sliced', memberId: 'm_agy' } },
  };

  const tasks = [
    ...base.tasks,
    // Session 2 tasks
    { ...base.tasks[0], id: 't_agy_active_2', sessionId: 'lane-agy-2' },
    { ...base.tasks[1], id: 't_codex_run_2', sessionId: 'lane-codex-2' },
    { ...base.tasks[2], id: 't_handoff_q_2', sessionId: 'lane-agy-2' },
    {
      id: 't_agy_q2',
      sessionId: 'lane-agy-2',
      memberId: 'm_agy',
      status: 'queued',
      engine: 'antigravity',
      queueReason: { code: 'session-busy' },
      input: {
        text: '请顺便核对角色阴影细节',
        engine: 'antigravity',
        memberId: 'm_agy',
        groupTurn: { roundId: 'round-agy-q2', seq: 1, kind: 'initial', directSingle: true, triggerUserMessageId: 'u_agy_q2' },
      },
    },
    // Session 3 tasks
    { ...base.tasks[0], id: 't_agy_active_3', sessionId: 'lane-agy-3' },
    { ...base.tasks[2], id: 't_handoff_q_3', sessionId: 'lane-agy-3' },
  ];
  // Rebind session 2 & 3 message taskIds so each session has its own independent task records.
  for (const m of sessions['grp-direct-q'].messages) {
    if (m.taskId === 't_agy_active') m.taskId = 't_agy_active_2';
    if (m.taskId === 't_codex_run') m.taskId = 't_codex_run_2';
    if (m.taskId === 't_handoff_q') m.taskId = 't_handoff_q_2';
  }
  for (const m of sessions['grp-tail-sliced'].messages) {
    if (m.taskId === 't_agy_active') m.taskId = 't_agy_active_3';
    if (m.taskId === 't_handoff_q') m.taskId = 't_handoff_q_3';
  }
  const taskMap = Object.fromEntries(tasks.map((tk) => [tk.id, tk]));

  const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--disable-background-networking'] });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block', reducedMotion: 'reduce' });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(12000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));

  await page.addInitScript((spaceId) => {
    localStorage.setItem('mh-v05-prefs', JSON.stringify({ space: spaceId, theme: 'light' }));
  }, space.id);

  await context.route('**/*', (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (req.resourceType() === 'eventsource') return route.fulfill({ status: 204 });
    if (url.pathname.startsWith('/api/')) {
      const sub = url.pathname.slice(5);
      if (sub === 'capabilities') return route.fulfill({ json: { spaces: { supported: true } } });
      if (sub === 'spaces') return route.fulfill({ json: { spaces: [space] } });
      if (sub === 'state') {
        return route.fulfill({
          json: { sessions, spaces: { [space.id]: space }, tasks: taskMap, workflows: {}, ui: {}, settings: {}, projects: {}, connections: engines },
        });
      }
      if (sub === 'sessions') return route.fulfill({ json: { sessions: Object.values(sessions) } });
      if (sub === 'connections') return route.fulfill({ json: { connections: Object.values(engines) } });
      if (sub === 'tasks') return route.fulfill({ json: { tasks } });
      if (sub === 'workflows') return route.fulfill({ json: { workflows: [] } });
      const sMatch = /^sessions\/([^/]+)$/.exec(sub);
      if (sMatch && sessions[sMatch[1]]) return route.fulfill({ json: sessions[sMatch[1]] });
      if (/^sessions\/[^/]+\/(artifacts|changes)$/.test(sub)) return route.fulfill({ json: { artifacts: [], turns: [], files: [] } });
      return route.fulfill({ json: {} });
    }
    const file = path.resolve(web, '.' + (url.pathname === '/' ? '/index.html' : url.pathname));
    return file.startsWith(web + path.sep) && fs.existsSync(file) ? route.fulfill({ path: file }) : route.abort();
  });

  // 1. Open Screenshot 2 scenario and enter side-by-side lanes view.
  await page.goto(`${origin}/#/task/grp-screenshot2`, { timeout: 30000 });
  await page.locator('.th-mrail:not([hidden])').waitFor();
  await page.locator('.th-mr-mode[data-mode="lanes"]').click();
  await page.locator('.th-lanes:not([hidden])').waitFor();

  const codexLane = page.locator('.th-lane[data-lane-member="m_codex"]');
  const agyLane = page.locator('.th-lane[data-lane-member="m_agy"]');
  await codexLane.waitFor();
  await agyLane.waitFor();

  // Codex lane: shows user prompt "你也注意画面如果有问题和Gemini反馈" with NO queued bar, plus broadcast.
  const codexPrompt = codexLane.locator('[data-block="u_codex_direct"]');
  await codexPrompt.waitFor();
  assert.match(await codexPrompt.textContent(), /你也注意画面如果有问题和Gemini反馈/);
  assert.equal(await codexLane.locator('.um-delivery').count(), 0, 'Codex lane must have no queued bar');
  assert.doesNotMatch(await codexLane.textContent(), /待处理|立即补充|撤回/);
  assert.equal(await codexLane.locator('[data-block="u_bc"]').count(), 1, 'broadcast prompt must appear in Codex lane');

  // Antigravity lane: MUST NOT show Codex's direct prompt and MUST NOT have 待处理/立即补充/撤回,
  // while STILL showing Antigravity's active reply + queued handoff chip + broadcast.
  assert.equal(await agyLane.locator('[data-block="u_codex_direct"]').count(), 0, 'Codex direct prompt must not leak into Antigravity lane');
  const agyText = await agyLane.textContent();
  assert.doesNotMatch(agyText, /你也注意画面如果有问题和Gemini反馈/, 'Antigravity lane text must not contain Codex direct prompt');
  assert.equal(await agyLane.locator('.um-delivery').count(), 0, 'Antigravity lane must have no bogus queued user delivery bar');
  assert.doesNotMatch(agyText, /待处理|立即补充|撤回/);
  await agyLane.locator('[data-block="a_agy_active"]').waitFor();
  assert.match(await agyLane.locator('[data-block="a_agy_active"]').textContent(), /正在精修主场景光照与地面材质过渡/);
  const agyHandoffChip = agyLane.locator('.is-group-handoff.is-queued');
  await agyHandoffChip.waitFor();
  assert.match(await agyHandoffChip.textContent(), /Codex.*等待\s*Antigravity\s*接力.*排队中/);
  assert.equal(await agyLane.locator('[data-block="u_bc"]').count(), 1, 'broadcast prompt must appear in Antigravity lane');

  // 2. Switch to unified view: prompt appears once with NO 待处理/立即补充/撤回, handoff chip shows 排队中.
  await page.locator('.th-mr-mode[data-mode="stream"]').click();
  await page.waitForFunction(() => document.querySelector('.th-lanes')?.hidden === true && document.querySelector('.th-scroll')?.hidden === false);
  const unifiedList = page.locator('#view .th-list');
  const unifiedPrompt = unifiedList.locator('[data-block="u_codex_direct"]');
  assert.equal(await unifiedPrompt.count(), 1, 'unified view must render user prompt exactly once');
  assert.equal(await unifiedPrompt.locator('.um-delivery').count(), 0, 'unified view user prompt must have no queued bar');
  assert.doesNotMatch(await unifiedPrompt.textContent(), /待处理|立即补充|撤回/);
  const unifiedChip = unifiedList.locator('.is-group-handoff.is-queued');
  await unifiedChip.waitFor();
  assert.match(await unifiedChip.textContent(), /Codex.*等待\s*Antigravity\s*接力.*排队中/);

  // 3. Direct queued user message regression: 2nd direct message to busy Antigravity shows 待处理 · 本轮结束后处理 [立即补充] [撤回] ONLY in Antigravity lane.
  await page.evaluate(() => { location.hash = '#/task/grp-direct-q'; });
  await page.locator('.th-mrail:not([hidden])').waitFor();
  await page.locator('.th-mr-mode[data-mode="lanes"]').click();
  await page.locator('.th-lanes:not([hidden])').waitFor();

  const agyDirectQ = agyLane.locator('[data-block="u_agy_q2"]');
  await agyDirectQ.waitFor();
  const agyDirectDelivery = agyDirectQ.locator('.um-delivery');
  await agyDirectDelivery.waitFor();
  assert.match(await agyDirectDelivery.textContent(), /待处理\s*·\s*本轮结束后处理/);
  const guideBtn = agyDirectDelivery.locator('button[data-action="th-queued-guide"]');
  const recallBtn = agyDirectDelivery.locator('button[data-action="th-queued-recall"]');
  assert.equal(await guideBtn.textContent(), '立即补充');
  assert.equal(await guideBtn.getAttribute('data-task'), 't_agy_q2');
  assert.equal(await recallBtn.textContent(), '撤回');
  assert.equal(await recallBtn.getAttribute('data-task'), 't_agy_q2');
  // Meanwhile Codex's direct prompt still stays out of Antigravity lane, and Antigravity's direct queued prompt stays out of Codex lane.
  assert.equal(await agyLane.locator('[data-block="u_codex_direct"]').count(), 0);
  assert.equal(await agyLane.locator('.is-group-handoff.is-queued').count(), 1);
  assert.equal(await codexLane.locator('[data-block="u_agy_q2"]').count(), 0, 'Antigravity direct queued message must not appear in Codex lane');
  assert.equal(await codexLane.locator('.um-delivery').count(), 0, 'Codex lane must stay free of Antigravity queued bar');

  // 4. Tail-sliced handoff regression: even without Codex initial agent message a_codex_1, u_codex_direct must NOT leak into Antigravity lane.
  await page.evaluate(() => { location.hash = '#/task/grp-tail-sliced'; });
  await page.locator('.th-mrail:not([hidden])').waitFor();
  await page.locator('.th-mr-mode[data-mode="lanes"]').click();
  await page.locator('.th-lanes:not([hidden])').waitFor();

  await codexLane.locator('[data-block="u_codex_direct"]').waitFor();
  assert.equal(await codexLane.locator('.um-delivery').count(), 0);
  assert.equal(await agyLane.locator('[data-block="u_codex_direct"]').count(), 0, 'tail-sliced Codex prompt must not leak into Antigravity lane');
  assert.equal(await agyLane.locator('.um-delivery').count(), 0);
  assert.doesNotMatch(await agyLane.textContent(), /你也注意画面如果有问题和Gemini反馈|待处理|立即补充|撤回/);
  await agyLane.locator('[data-block="a_agy_active"]').waitFor();
  await agyLane.locator('.is-group-handoff.is-queued').waitFor();

  // Also check unified view on the tail-sliced session.
  await page.locator('.th-mr-mode[data-mode="stream"]').click();
  await page.waitForFunction(() => document.querySelector('.th-lanes')?.hidden === true && document.querySelector('.th-scroll')?.hidden === false);
  assert.equal(await unifiedList.locator('[data-block="u_codex_direct"]').count(), 1);
  assert.equal(await unifiedList.locator('[data-block="u_codex_direct"] .um-delivery').count(), 0);
  await unifiedList.locator('.is-group-handoff.is-queued').waitFor();

  assert.deepEqual(errors, []);
});
