'use strict';
// Full frontend model + overview with synthetic persisted collaboration records.
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const { executionFromEvents } = require('../app/lib/turn-view');
const source = name => fs.readFileSync(path.join(__dirname, '../v05/js', name), 'utf8');
const copy = value => JSON.parse(JSON.stringify(value));
function fixture() {
  const noop = () => {};
  const MH = { api: { enc: encodeURIComponent }, emit: noop, on: noop, actions: {}, icon: () => '', tile: () => '', esc: value => String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;') };
  const env = { MH, window: { MH }, document: { addEventListener: noop }, localStorage: { getItem: () => null }, setTimeout: noop, clearTimeout: noop, setInterval: noop, clearInterval: noop, requestAnimationFrame: noop };
  vm.runInNewContext(source('model.js'), env);
  vm.runInNewContext(source('overview.js'), env);
  return { MH, M: MH.model, O: MH.overview, env };
}
function item(id, tool, status, states, order, children = ['child']) {
  return { id, type: 'collabAgentToolCall', status, collaboration: { source: 'codex-native', tool, threadId: 'parent', senderThreadId: 'parent', turnId: 'turn', receiverThreadIds: children, agentsStates: states, observedOrder: order, prompt: 'Review parser' } };
}
function session(items) { return { id: 's', engine: 'codex', nativeId: 'parent', nativeIds: { codex: 'parent' }, messages: [{ id: 'm', role: 'agent', engine: 'codex', execution: { items } }] }; }

test('completed spawn plus repeated waits count one genuinely running child', () => {
  const f = fixture(), s = session([
    item('spawn', 'spawnAgent', 'completed', { child: { status: 'running' } }, 1),
    item('wait1', 'wait', 'completed', { child: { status: 'running' } }, 2),
    item('wait2', 'wait', 'completed', { child: { status: 'running' } }, 3),
  ]);
  const d = f.O.data(s);
  assert.equal(d.subs.length, 1);
  assert.equal(d.subs[0].st, 'running');
  assert.match(f.O.cardHtml(d), /1 进行中/);
  assert.doesNotMatch(f.O.cardHtml(d), /1 完成/);
});

test('Codex activity receipts update one child of the reporting lane and a late replay cannot reopen it', () => {
  const {M, O, MH} = fixture();
  MH.engineName = String;
  const parent = {id:'group', groupLanes:{codex:'lane'}, messages:[]};
  const lane = {...session([]), id:'lane', parentSessionId:parent.id};
  M.children.set(lane.id, lane);
  const scope = {threadId:'parent', turnId:'turn'};
  const stream = [];
  function push(item, method = 'item/started', envelope = scope) {
    stream.push({type:'notification', method, params:{...envelope,item}});
    lane.messages[0].execution = executionFromEvents('codex', stream, scope, 'codex');
    return M.agentProjection(parent).native;
  }
  const activity = (id, kind, overrides) => ({
    id, type:'subAgentActivity', kind, agentThreadId:'child', agentPath:'/root/reviewer',
    model:'review-model', reasoningEffort:'high', ...overrides,
  });

  assert.equal(push(activity('foreign', 'started', {agentThreadId:'other'}),
    'item/started', {threadId:'foreign',turnId:'turn'}).length, 0);
  assert.equal(push(activity('wrong-turn', 'started', {agentThreadId:'outside'}),
    'item/started', {threadId:'parent',turnId:'old-turn'}).length, 0);
  const start = activity('begin','started');
  const [initial] = push(start);
  assert.ok(initial, 'subAgentActivity alone is sufficient evidence of a child thread');
  assert.equal(initial.nativeThreadId,'child');
  assert.equal(initial.ownerSessionId,lane.id);
  assert.equal(initial.state,'running');
  assert.match(initial.title,/reviewer$/);
  assert.equal(initial.model,'review-model');
  assert.equal(initial.effort,'high');
  assert.equal(push({id:'spawn',type:'collabAgentToolCall',tool:'spawnAgent',status:'completed',
    senderThreadId:'parent',receiverThreadIds:['child'],agentsStates:{child:{status:'running'}}},'item/completed').length,1);
  assert.equal(push(activity('stop','interrupted'))[0].state,'interrupted');
  assert.equal(push(activity('talk','interacted'))[0].state,'interrupted','an interaction alone cannot establish liveness');
  assert.equal(push(activity('finish','completed'))[0].state,'done');
  const rows = push(start,'item/completed');
  assert.equal(rows.length,1);
  assert.equal(rows[0].state,'done','a late tool completion repeats the old start activity');
  assert.equal(rows[0].id,initial.id);
  assert.equal(O.data(parent).subs.length,1);
  assert.match(O.cardHtml(O.data(parent)),/is-done">已完成</);
});

test('group overview and details deduplicate mirrored lane events and retain native ownership for equal thread IDs', () => {
  const f = fixture(), root = {id:'group',groupLanes:{alpha:'lane-a',beta:'lane-b'},messages:[]};
  f.MH.engineName = String;
  const spawn = item('a-call','spawnAgent','completed',{child:{status:'running'}},1);
  const done = item('a-call','spawnAgent','completed',{child:{status:'completed'}},3);
  const laneA = {...session([spawn]),id:'lane-a',title:'Alpha',parentSessionId:root.id,groupLane:{parentSessionId:root.id}};
  laneA.messages[0].nativeId = 'parent';
  const laneB = {...session([spawn]),id:'lane-b',title:'Beta',parentSessionId:root.id};
  const managed = {id:'managed',parentSessionId:laneA.id,title:'Worker',messages:[],managedOrigin:{role:'worker',parentSessionId:laneA.id}};
  const side = {id:'side',parentSessionId:root.id,panelSideChatOf:root.id,title:'Side',messages:[]};
  const foreign = {id:'unrelated',title:'other',parentSessionId:'other',messages:[]};
  root.messages = [{...laneA.messages[0],id:'mirror',laneSessionId:laneA.id,laneMessageId:'m',execution:{items:[done]}},
    {...laneA.messages[0],id:'untrusted-mirror',laneSessionId:foreign.id,laneMessageId:'m'}];
  for (const child of [laneA,laneB,managed,side,foreign]) f.M.children.set(child.id,child);
  const group = f.M.agentProjection(root);
  assert.deepEqual(copy(group.kids.map(c=>c.id)),['managed']);
  assert.deepEqual([...group.laneIds].sort(),['lane-a','lane-b']);
  assert.equal(group.native.length,2);
  const [a,b] = group.native;
  assert.equal(a.state,'done'); assert.equal(a.observations.length,1); assert.equal(b.state,'running');
  assert.notEqual(a.id,b.id);
  assert.equal(f.M.nativeAgent(root,a.id).ownerSessionId,laneA.id);
  assert.equal(f.M.nativeAgent(root,b.id).ownerSessionId,laneB.id);
  assert.equal(f.M.nativeAgent(root,a.sourceId),null);
  assert.equal(f.M.nativeAgent(laneA,b.id),null);
  assert.deepEqual(copy(f.M.agentProjection(laneA).kids.map(c=>c.id)),[managed.id]);
  assert.equal(f.O.data(root).subs.length,3);
  laneA.messages[0].execution.items = [];
  assert.equal(f.M.nativeAgent(root,a.id).state,'done','mirror activity survives a stale original');
  laneA.messages[0].execution.items = [item('a-call','wait','completed',{child:{status:'failed'}},4)];
  assert.equal(f.M.nativeAgent(root,a.id).state,'failed','newer original wins when the mirror lags');
});

test('group subscription accepts registered lane grandchildren and rejects foreign events and side chats', () => {
  const f = fixture(), root = {id:'group',groupLanes:{alpha:'lane-a'},messages:[]};
  const lane = {id:'lane-b',parentSessionId:root.id,groupLane:{parentSessionId:root.id},messages:[]};
  f.M.sessions.push(root); f.M.children.set(lane.id,lane);
  let handlers;
  f.MH.api.stream = (_,listeners) => { handlers = listeners; return () => {}; };
  f.M.watch(root.id);
  const receive = (id,parentSessionId,extra={}) => handlers['child-session']({session:{id,parentSessionId,messages:[],...extra}});
  receive('a','lane-a'); receive('b','lane-b'); receive('unowned','foreign'); receive('side','lane-b',{panelSideChatOf:'lane-b'});
  assert.ok(f.M.children.has('a')); assert.ok(f.M.children.has('b'));
  assert.equal(f.M.children.has('unowned'),false); assert.equal(f.M.children.has('side'),false);
  f.M.children.set('lane-a',{id:'lane-a',parentSessionId:'foreign'});
  receive('rebound','lane-a'); assert.equal(f.M.children.has('rebound'),false);
  f.M.unwatch(); receive('late','lane-b'); assert.equal(f.M.children.has('late'),false);
});

test('member-only group shows zero subagents and older message-owned lanes still expose genuine children', () => {
  const f = fixture();
  f.MH.engineName = String;
  const root = {id:'group',groupLanes:{alpha:'by-map'},messages:[
    {id:'old-slot',role:'agent',laneSessionId:'by-mirror'},
    {id:'text',role:'user',text:'by-title'}
  ]};
  const children = ['by-map','by-mirror','by-marker'];
  for (const id of children) f.M.children.set(id,{id,parentSessionId:'group',messages:[],groupLane:id === 'by-marker' ? {memberId:'beta'} : undefined});
  assert.equal(f.M.agentProjection(root).total,0);
  assert.equal(f.O.data(root).subs.length,0);
  const grandchild = {id:'worker',parentSessionId:'by-mirror',title:'Codex',managedOrigin:{role:'worker'},messages:[]};
  f.M.children.set(grandchild.id,grandchild);
  f.M.children.set('by-title',{id:'by-title',parentSessionId:'group',title:'Antigravity',messages:[]});
  assert.deepEqual(copy(f.M.agentProjection(root).kids.map(c=>c.id)),['by-title','worker']);
  f.M.children.delete('by-mirror');
  assert.deepEqual(copy(f.M.agentProjection(root).kids.map(c=>c.id)),['by-title','worker'],'parent mirror supplies ownership until the lane loads');
  f.M.children.set('by-mirror',{id:'by-mirror',parentSessionId:'foreign',messages:[]});
  assert.deepEqual(copy(f.M.agentProjection(root).kids.map(c=>c.id)),['by-title'],'rebound lane cannot expose its children');
});

test('reported Antigravity workers retain owner and title through idle, wake and kill without recounting requests', () => {
  const {M,O,MH} = fixture();
  MH.engineName = String;
  const owner = {id:'lane',parentSessionId:'group',engine:'antigravity',messages:[]};
  const root = {id:'group',groupLanes:{agy:owner.id},messages:[]};
  M.children.set(owner.id,owner);
  const observation = (id,order,status,extra={}) => ({id,status:'completed',collaboration:{
    source:'antigravity-native',threadId:'parent',tool:'manage_subagents',receiverThreadIds:['worker'],
    agentsStates:{worker:{status,...extra}},observedOrder:order}});
  const first = observation('first',1,'running',{role:'Code\u202e Reviewer'});
  const second = observation('latest',2,'idle',{title:'Review <code>',message:'Checked the synthetic fixture'});
  const mirror = {id:'copy',role:'agent',engine:'antigravity',nativeId:'parent',laneSessionId:owner.id,laneMessageId:'m',execution:{items:[second]}};
  owner.messages = [{id:'m',role:'agent',engine:'antigravity',nativeId:'parent',execution:{items:[first]}}];
  root.messages.push(mirror);
  const inspect = () => M.agentProjection(root).native;
  assert.equal(inspect().length,1);
  const row = inspect()[0];
  assert.equal(row.ownerSessionId,owner.id);
  assert.equal(row.role,'Code Reviewer');
  assert.equal(row.title,'Review <code>');
  assert.equal(row.state,'idle');
  assert.equal(row.message,'Checked the synthetic fixture');
  assert.match(O.cardHtml(O.data(root)),/1 空闲/);
  assert.doesNotMatch(O.cardHtml(O.data(root)),/Review <code>|状态未知/);
  mirror.execution.items = [second,observation('wake',3,'running')];
  assert.equal(M.nativeAgent(root,row.id).state,'running');
  assert.equal(M.nativeAgent(root,row.id).title,'Review <code>');
  mirror.execution.items.push(observation('kill',4,'killed'),observation('stale-wake',5,'running'));
  assert.equal(inspect().length,1);
  assert.equal(inspect()[0].state,'killed');
  assert.match(O.cardHtml(O.data(root)),/已终止/);
  // The tool name itself, a different parent native session, or another engine cannot create rows.
  owner.messages[0].execution.items = [
    {id:'raw',type:'invoke_subagent',status:'completed'},
    {...first,collaboration:{...first.collaboration,tool:'run_command'}},
    {...first,collaboration:{...first.collaboration,threadId:'foreign'}}
  ];
  root.messages = [];
  assert.equal(inspect().length,0);
  owner.messages[0].engine = 'codex';
  owner.messages[0].execution.items = [first];
  assert.equal(inspect().length,0);
});

test('Antigravity Run swarm add, status and kill project into native agents and overview while excluding coordinator and group lanes', () => {
  const { M, O, MH } = fixture();
  MH.engineName = String;
  const agyLane = {
    id: 'lane-agy', parentSessionId: 'group', groupLane: { parentSessionId: 'group', memberId: 'agy' },
    engine: 'antigravity', title: 'Antigravity',
    messages: [{ id: 'm-agy', role: 'agent', engine: 'antigravity', nativeId: 'parent', execution: { items: [] } }],
  };
  const codexLane = {
    id: 'lane-codex', parentSessionId: 'group', groupLane: { parentSessionId: 'group', memberId: 'codex' },
    engine: 'codex', title: 'Codex', messages: [],
  };
  const root = { id: 'group', title: 'Swarm Group', groupLanes: { agy: agyLane.id, codex: codexLane.id }, messages: [] };
  M.children.set(agyLane.id, agyLane);
  M.children.set(codexLane.id, codexLane);

  const stream = [];
  const wrap = (update, sessionUpdate = 'tool_call_update') => ({
    type: 'notification', method: 'session/update',
    params: { sessionId: 'parent', update: { sessionUpdate, ...update } },
  });
  function push(...updates) {
    stream.push(...updates);
    agyLane.messages[0].execution = executionFromEvents('antigravity', stream, { sessionId: 'parent' }, 'acp');
    return M.agentProjection(root);
  }

  let proj = push(
    wrap({ toolCallId: 'sw-title', title: 'Run swarm', status: 'completed', rawInput: { action: 'title', title: 'Audit' }, rawOutput: { status: 'ok', title: 'Audit' } }),
    wrap({ toolCallId: 'sw-models', title: 'Run swarm', status: 'completed', rawInput: { action: 'models' }, rawOutput: { models: ['gemini-4'] } }),
  );
  assert.deepEqual(copy(proj.kids), []);
  assert.deepEqual(copy(proj.native), []);
  assert.deepEqual([...proj.laneIds].sort(), [agyLane.id, codexLane.id]);
  assert.equal(O.data(root).subs.length, 0);

  proj = push(
    wrap({ toolCallId: 'sw-add', title: 'Run swarm', status: 'in_progress', rawInput: { action: 'add', name: 'ui-auditor' } }, 'tool_call'),
    wrap({ toolCallId: 'sw-add', status: 'completed', rawOutput: { status: 'added', name: 'ui-auditor' } }),
  );
  assert.equal(proj.kids.length, 0);
  assert.equal(proj.native.length, 1);
  assert.equal(proj.native[0].source, 'antigravity-native');
  assert.equal(proj.native[0].ownerSessionId, agyLane.id);
  assert.equal(proj.native[0].nativeThreadId, 'swarm:ui-auditor');
  assert.equal(proj.native[0].title, 'ui-auditor');
  assert.equal(proj.native[0].state, 'running');
  assert.equal(proj.native[0].observations[0].tool, 'swarm');
  let ov = O.data(root);
  assert.equal(ov.subs.length, 1);
  assert.equal(ov.subs[0].title, 'ui-auditor');
  assert.equal(ov.subs[0].st, 'running');
  assert.match(O.cardHtml(ov), /1 进行中/);

  proj = push(
    wrap({ toolCallId: 'sw-status', title: 'Run swarm', status: 'in_progress', rawInput: { action: 'status' } }),
    wrap({ toolCallId: 'sw-status', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: JSON.stringify({
      title: 'Audit',
      members: [
        { name: 'coordinator', role: 'coordinator', state: 'waiting', killed: false },
        { name: 'ui-auditor', role: 'worker', state: 'working', killed: false },
        { name: 'perf-auditor', role: 'worker', state: 'waiting', killed: false },
        { name: 'verifier', role: 'worker', state: 'stopped', killed: false },
      ],
    }) } }] }),
  );
  // Mirroring the same lane message onto root must keep swarm workers deduplicated.
  root.messages = [{ ...agyLane.messages[0], id: 'mirror-agy', laneSessionId: agyLane.id, laneMessageId: 'm-agy', execution: copy(agyLane.messages[0].execution) }];
  proj = M.agentProjection(root);
  assert.equal(proj.kids.length, 0);
  assert.deepEqual(copy(proj.native.map(r => [r.nativeThreadId, r.title, r.state])), [
    ['swarm:ui-auditor', 'ui-auditor', 'running'],
    ['swarm:perf-auditor', 'perf-auditor', 'idle'],
    ['swarm:verifier', 'verifier', 'interrupted'],
  ]);
  assert.equal(proj.native.some(r => /coordinator/.test(r.nativeThreadId) || r.title === 'coordinator'), false);
  ov = O.data(root);
  assert.deepEqual(copy(ov.subs.map(r => [r.title, r.st])), [
    ['ui-auditor', 'running'],
    ['perf-auditor', 'idle'],
    ['verifier', 'interrupted'],
  ]);
  const statusHtml = O.cardHtml(ov);
  assert.match(statusHtml, /1 进行中/);
  assert.match(statusHtml, /1 中断/);
  assert.match(statusHtml, /1 空闲/);
  assert.match(statusHtml, /is-running">进行中</);
  assert.match(statusHtml, /is-idle">空闲</);
  assert.match(statusHtml, /is-interrupted">已中断</);
  assert.doesNotMatch(statusHtml, /coordinator|状态未知|Antigravity|Codex/);

  const uiId = proj.native[0].id;
  proj = push(
    wrap({ toolCallId: 'sw-kill', title: 'Run swarm', status: 'completed', rawInput: { action: 'kill', name: 'ui-auditor' }, rawOutput: { status: 'killed', name: 'ui-auditor' } }),
    wrap({ toolCallId: 'sw-stale', title: 'Run swarm', status: 'completed', rawInput: { action: 'status' }, rawOutput: { members: [{ name: 'ui-auditor', role: 'worker', state: 'working', killed: false }] } }),
  );
  assert.equal(proj.native.length, 3);
  assert.equal(M.nativeAgent(root, uiId).state, 'killed');
  assert.equal(M.nativeAgent(root, uiId).observations.length, 4);
  ov = O.data(root);
  assert.equal(ov.subs.length, 3);
  assert.equal(ov.subs.find(r => r.title === 'ui-auditor').st, 'killed');
  const killedHtml = O.cardHtml(ov);
  assert.match(killedHtml, /1 终止/);
  assert.match(killedHtml, /is-killed">已终止</);

  // Non-antigravity engines and foreign native thread IDs cannot project tool: "swarm".
  const swarmItem = agyLane.messages[0].execution.items.find(it => it.collaboration?.tool === 'swarm');
  assert.ok(swarmItem);
  root.messages = [];
  agyLane.messages[0].execution = { items: [{ ...swarmItem, collaboration: { ...swarmItem.collaboration, threadId: 'foreign' } }] };
  assert.equal(M.agentProjection(root).native.length, 0);
  agyLane.messages[0].engine = 'codex';
  agyLane.messages[0].execution = { items: [swarmItem] };
  assert.equal(M.agentProjection(root).native.length, 0);
});

test('native child terminal states use observed event order instead of tool insertion order', () => {
  const f = fixture(), s = session([
    item('spawn', 'spawnAgent', 'completed', { child: { status: 'failed', message: 'late failure' } }, 8),
    item('wait', 'wait', 'completed', { child: { status: 'running', message: 'earlier' } }, 2),
  ]);
  const row = f.M.nativeAgentsOf(s)[0];
  assert.equal(row.state, 'failed'); assert.equal(row.message, 'late failure');
  assert.equal(row.observations.length, 2);
  assert.equal(row.nativeThreadId, 'child');
});

test('unknown, failed and interrupted children never contribute to completed counts', () => {
  const f = fixture(), s = session([item('spawn', 'spawnAgent', 'completed', {
    one: { status: 'failed' }, two: { status: 'interrupted' }, three: { status: 'future-status' }, four: { status: 'completed' },
  }, 1, ['one', 'two', 'three', 'four'])]);
  const rows = f.M.nativeAgentsOf(s);
  assert.deepEqual(Array.from(rows, row => row.state), ['failed', 'interrupted', 'unknown', 'done']);
  assert.equal(f.O.data(s).subs.filter(row => row.st === 'done').length, 1);
});

test('generic task tools and foreign parent records cannot create native members', () => {
  const f = fixture(), foreign = item('foreign', 'spawnAgent', 'completed', { other: { status: 'running' } }, 1, ['other']);
  foreign.collaboration.threadId = 'other-parent'; foreign.collaboration.senderThreadId = 'other-parent';
  const s = session([{ id: 'generic', type: 'task', status: 'completed' }, foreign]);
  assert.equal(f.M.nativeAgentsOf(s).length, 0);
  assert.equal(f.O.data(s).subs.length, 0);
});

test('equal-length plan edits change signatures and explicit empty plan clears prior work', () => {
  const f = fixture(), s = { id: 's', messages: [{ role: 'agent', engine: 'codex', execution: { plan: { steps: [{ step: 'Alpha', status: 'inProgress' }] } } }] };
  const before = f.O.planSig(s);
  s.messages[0].execution.plan.steps[0].step = 'Bravo';
  assert.notEqual(f.O.planSig(s), before);
  assert.match(f.O.planHtml(f.O.data(s)), /Bravo/);
  s.messages.push({ role: 'agent', engine: 'codex', execution: { plan: { steps: [] } } });
  assert.equal(f.O.data(s).plan, null);
  assert.doesNotMatch(f.O.planHtml(f.O.data(s)), /Alpha|Bravo/);
});

test('managed plan is the real plan source and workflow does not masquerade as it', () => {
  const f = fixture(), s = { id: 's', managedPlan: { steps: [{ step: 'managed work', status: 'pending' }], revision: 2 }, messages: [] };
  assert.equal(f.O.data(s).plan.steps[0].text, 'managed work');
  s.managedPlan.steps = [];
  f.M.workflows = [{ id: 'wf', sessionId: 's', name: 'workflow', steps: [{ engine: 'pi', status: 'running' }] }];
  assert.equal(f.O.data(s).plan, null);
});

test('unknown guide receipt is not cancellable in overview and queue signatures track equal-length edits', () => {
  const f = fixture(), s = { id: 's', messages: [] };
  f.M.tasks = [{ id: 'q', sessionId: 's', status: 'queued', input: { text: 'Alpha' }, steerDelivery: { state: 'unknown' } }];
  const before = f.O.taskSig(s);
  f.M.tasks[0].input.text = 'Bravo';
  assert.notEqual(f.O.taskSig(s), before);
  assert.doesNotMatch(f.O.tasksHtml(s), /data-action="pn-task-cancel"/);
  assert.doesNotMatch(f.O.tasksHtml(s), /全局第\s*\d/);
});

test('receiver-only observations preserve known state but explicit unknown status replaces it', () => {
  const f = fixture(), s = session([
    item('spawn', 'spawnAgent', 'completed', { child: { status: 'running' } }, 1),
    item('wait', 'wait', 'completed', {}, 2),
  ]);
  assert.equal(f.M.nativeAgentsOf(s)[0].state, 'running');
  s.messages[0].execution.items.push(item('wait3', 'wait', 'completed', { child: { status: 'future-status' } }, 3));
  assert.equal(f.M.nativeAgentsOf(s)[0].state, 'unknown');
});

test('plan ownership chooses the newer real engine source and never revives a cleared plan', () => {
  const f = fixture(), s = { id: 's', managedPlan: { steps: [{ step: 'Pi latest', status: 'pending' }], ownerTaskId: 'pi-task' }, messages: [
    { role: 'agent', engine: 'codex', taskId: 'old', execution: { plan: { steps: [{ step: 'Codex old', status: 'completed' }] } } },
    { role: 'agent', engine: 'pi', taskId: 'pi-task', execution: { plan: { steps: [{ step: 'Pi stale projection', status: 'pending' }] } } },
  ] };
  assert.equal(f.O.data(s).plan.steps[0].text, 'Pi latest');
  s.messages.push({ role: 'agent', engine: 'codex', execution: { plan: { steps: [{ step: 'Codex newest', status: 'pending' }] } } });
  assert.equal(f.O.data(s).plan.steps[0].text, 'Codex newest');
  s.messages.at(-1).execution.plan.steps = [];
  assert.equal(f.O.data(s).plan, null);
});

test('workflow steps remain separate from both user message records and model plans', () => {
  const f = fixture(), s = { id: 's', messages: [] };
  f.M.tasks = [{ id: 'wf-step', workflowId: 'wf', sessionId: 's', status: 'running', input: { text: 'WORKFLOW_STEP_ONLY' } }];
  f.M.workflows = [{ id: 'wf', sessionId: 's', name: 'REAL_WORKFLOW', status: 'running', steps: [{ engine: 'pi', role: 'reviewer', status: 'running' }] }];
  assert.equal(f.O.activeCount(s), 0);
  assert.equal(f.O.data(s).plan, null);
  const html = f.O.tasksHtml(s);
  assert.match(html, /团队工作流/); assert.match(html, /REAL_WORKFLOW/);
  assert.doesNotMatch(html, /WORKFLOW_STEP_ONLY/);
});

test('legacy conflicting child snapshots without observation order stay unknown instead of guessing a terminal', () => {
  const f = fixture(), s = session([
    item('spawn', 'spawnAgent', 'completed', { child: { status: 'running' } }, undefined),
    item('wait', 'wait', 'completed', { child: { status: 'completed' } }, undefined),
  ]);
  assert.equal(f.M.nativeAgentsOf(s)[0].state, 'unknown');
});

test('parent waiting for managed children is distinct from human or preparation waits', () => {
  const f = fixture(), s = { id: 's', messages: [] };
  f.M.tasks = [{ id: 'parent', sessionId: 's', status: 'running', executionPhase: 'waiting-for-children', input: { text: 'parent work' } }];
  assert.equal(f.M.sessionStatus(s).label, '等待子智能体');
  const html = f.O.tasksHtml(s);
  assert.match(html, /等待子智能体/); assert.doesNotMatch(html, /等待人工处理|准备中/);
});
