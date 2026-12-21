'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function fixture() {
  const MH = { actions: {}, views: {}, icon: () => '', engineName: String, model: {
    isRunningStatus: value => ['inProgress', 'running'].includes(value),
    isLiveMessage: m => m.status === 'streaming' || m.status === 'stopping'
  }};
  const source = fs.readFileSync(path.resolve(__dirname, '../v05/js/view-thread.js'), 'utf8');
  vm.runInNewContext(source.replace('let ctx = null;', 'let ctx = MH.context = { id:"g", ui:{} }; MH.debugView = { filterMessagesForMember, codexReplyFor };'), { window: { MH } });
  const s = { id: 'g', groupLanes: { a: 'lane-a', b: 'lane-b' }, messages: [] };
  const agent = (id, memberId, extra) => ({ role: 'agent', id, engine: 'codex', memberId, status: 'streaming',
    laneSessionId: s.groupLanes[memberId], laneMessageId: 'local-id', turnId: 'local-turn', ...extra });
  const activity = () => MH.teamMemberLiveInfo(s, { id: 'a' });
  const question = () => MH.debugView.codexReplyFor(s);
  const ids = member => Array.from(MH.debugView.filterMessagesForMember(s, null, s.messages, member), m => m.id);
  return { s, agent, activity, question, ids, ctx: MH.context };
}

test('completed pending records and subsequent queue entries cannot obscure the current activity', () => {
  const { s, agent, activity } = fixture();
  s.messages.push(agent('old', 'a', { status: 'completed', approvals: [{ status: 'pending' }] }),
    agent('live', 'a', { text: '进展', execution: { items: [{ type: 'commandExecution', status: 'inProgress' }] } }),
    agent('later', 'a', { laneMessageId: null, turnId: null, deliveryState: 'queued' }));
  assert.equal(activity().liveMid, 'live');
  assert.match(activity().label, /运行命令/);
  s.messages[1].executionEnded = true;
  assert.equal(activity().label, '排队中');
  assert.equal(activity().liveMid, null);
});

test('retry, directed and broadcast prompts stay tied to the original round', () => {
  const { s, agent, ids } = fixture();
  s.messages.push({ role: 'user', id: 'ua', groupRoundId: 'one' },
    agent('aa', 'a', { groupTurn: { triggerUserMessageId: 'ua', roundId: 'one' } }),
    { role: 'user', id: 'ub', groupRoundId: 'two' },
    agent('ab', 'b', { groupTurn: { triggerUserMessageId: 'ub', roundId: 'two' } }),
    agent('retry', 'a', { groupTurn: { triggerUserMessageId: 'ua', roundId: 'three' } }),
    { role: 'user', id: 'both', groupRoundId: 'four' },
    agent('bothA', 'a', { groupTurn: { roundId: 'four' } }), agent('bothB', 'b', { groupTurn: { roundId: 'four' } }));
  assert.deepEqual(ids('a'), ['ua', 'aa', 'retry', 'both', 'bothA']);
  assert.deepEqual(ids('b'), ['ub', 'ab', 'both', 'bothB']);
});

test('overlapping question ids across lanes do not steal a card or acknowledge the other member', () => {
  const { s, agent, ctx, question, activity } = fixture();
  const ask = { asyncQuestionItemId: 'q', asyncQuestions: [{ id: 'field', question: '哪一项？' }] };
  s.messages.push(agent('a1', 'a', ask));
  ctx.dockActive = question();
  s.messages.push(agent('b1', 'b', ask));
  assert.equal(question().message.id, 'a1');
  assert.match(activity().label, /可回答/);
  s.messages.push({ id: 'answer', role: 'user', steer: true, memberId: 'a', laneSessionId: 'lane-a',
    expectedTurnId: 'local-turn', steerReplyId: 'local-id', steerQuestionItemId: 'q' });
  assert.equal(question().message.id, 'b1');
  assert.doesNotMatch(activity().label, /可回答/);
});
