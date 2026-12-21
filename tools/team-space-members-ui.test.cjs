'use strict';
// Execute production mapping, template and transport code against synthetic objects only.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const read = file => fs.readFileSync(path.join(__dirname, '../v05/js', file), 'utf8');
const source = read('view-teams.js');
function fixture() {
  const space = { id: 'sp_team', members: [
    { id: 'm_code01aa', name: 'Alice', engine: 'codex', model: 'model-a', effort: 'high', executionMode: 'read-only', brief: 'ALICE_BRIEF' },
    { id: 'm_code02bb', name: 'Bob', engine: 'codex', model: 'model-b', effort: 'low', executionMode: 'project', brief: 'BOB_BRIEF' }
  ] };
  const env = { esc: String, MH: { engineName: String, spaces: { current: () => space, byId: id => id === space.id ? space : null } }, M: { session: id => ({ id, spaceId: id === 'personal' ? null : space.id }) } };
  const from = source.indexOf('  function currentSpace('), to = source.indexOf('  function stepSourceProblem(', from);
  assert.ok(from > 0 && to > from);
  vm.runInNewContext(source.slice(from, to) + '\nthis.T = {currentSpace, spaceMember, effectiveSpaceStep, memberOptions, normalizeMode, stepModeProblem};', env);
  return { ...env, space };
}
test('same-engine steps bind different explicit members and never infer missing identity', () => {
  const f = fixture(), base = { engine: 'codex', role: 'review', model: 'template', instruction: 'ONLY_STEP_TEXT' };
  const alice = f.T.effectiveSpaceStep({ ...base, memberId: 'm_code01aa' }, f.space);
  const bob = f.T.effectiveSpaceStep({ ...base, memberId: 'm_code02bb' }, f.space);
  assert.equal(alice.model, 'model-a'); assert.equal(bob.model, 'model-b');
  assert.equal(alice.executionMode, 'read-only'); assert.equal(bob.executionMode, 'project');
  assert.equal(alice.instruction, 'ONLY_STEP_TEXT'); assert.equal(alice.brief, undefined);
  assert.equal(f.T.effectiveSpaceStep({ ...base, memberId: null }, f.space).model, 'template');
  assert.equal(f.T.effectiveSpaceStep(base, f.space).memberId, undefined);
  assert.equal(base.model, 'template');
});
test('member selector has explicit no-member and visible deleted-member states', () => {
  const f = fixture();
  const html = f.T.memberOptions(f.space, 'm_code02bb');
  assert.match(html, /value="">不绑定空间成员/);
  assert.match(html, /value="m_code02bb" selected/);
  assert.match(f.T.memberOptions(f.space, 'm_gone'), /value="m_gone" selected disabled>[^<]*重新选择/);
  assert.equal(f.T.currentSpace('personal'), null);
});
test('pending and paused workflow configurations never resolve again against changed member profiles', () => {
  const f = fixture();
  const frozen = { memberId: 'm_code01aa', engine: 'codex', model: 'frozen-model', effort: 'low', executionMode: 'read-only', memberSnapshot: { memberId: 'm_code01aa', name: 'Original Alice' } };
  f.space.members[0].name = 'Renamed Alice'; f.space.members[0].executionMode = 'project';
  for (const status of ['pending', 'paused']) {
    const step = { ...frozen, status };
    const resolved = f.T.effectiveSpaceStep(step, f.space);
    assert.deepEqual(JSON.parse(JSON.stringify(resolved)), step);
    assert.notEqual(resolved, step);
  }
  f.space.members = [];
  assert.equal(f.T.effectiveSpaceStep(frozen, f.space).memberSnapshot.name, 'Original Alice');
  const noMember = { ...frozen, memberSnapshot: null, memberId: null };
  assert.deepEqual(JSON.parse(JSON.stringify(f.T.effectiveSpaceStep(noMember, f.space))), noMember);
});
test('team monitor and conversation ready card display the frozen member name', () => {
  const from = source.indexOf('  const stepName ='), to = source.indexOf('\n', from);
  const env = {}; vm.runInNewContext(source.slice(from, to) + '\nthis.name = stepName;', env);
  const step = { engine: 'codex', role: 'Template role', executionMode: 'read-only', model: 'frozen-model', memberSnapshot: { memberId: 'm_code01aa', name: 'Original Alice' } };
  assert.equal(env.name(step, 0), 'Original Alice');
  const thread = read('view-thread.js'), start = thread.indexOf('  function readyHtml('), end = thread.indexOf('\n  function ', start + 10);
  assert.ok(start > 0 && end > start);
  const context = { esc: String, M: { teams: () => [], agentUsable: () => true }, MH: { tile: () => '', engineName: String, modeLabel: String, icon: () => '' } };
  vm.runInNewContext(thread.slice(start, end) + '\nthis.render = readyHtml;', context);
  const html = context.render({ id: 'wf', name: 'Frozen team', status: 'idle', steps: [step] });
  assert.match(html, /Original Alice/); assert.match(html, /frozen-model/); assert.match(html, /read-only/);
  assert.doesNotMatch(html, /Template role/);
});
test('template sanitization preserves explicit mapping and does not store member brief', () => {
  const f = fixture();
  f.T.LIM = { role: 24, instruction: 4000, group: 48, name: 40, desc: 200 }; f.T.MAX_STEPS = 12;
  const from = source.indexOf('  function cleanStep('), to = source.indexOf('  async function writeTeams(', from);
  vm.runInNewContext(source.slice(from, to) + '\nthis.clean = cleanTeam;', f);
  const result = f.clean({ id: 'team', name: 'Team', steps: [{ engine: 'codex', memberId: 'm_code01aa', executionMode: 'read-only', brief: 'SHOULD_NOT_COPY' }, { engine: 'codex', executionMode: 'read-only' }] });
  assert.equal(result.steps[0].memberId, 'm_code01aa');
  assert.equal(result.steps[1].memberId, null);
  assert.equal(result.steps[0].brief, undefined);
  assert.equal(result.steps[0].executionMode, 'read-only');
  assert.equal(result.steps[1].executionMode, 'project');
});
test('composer workflow transport preserves both explicit member and no-member steps', () => {
  const src = read('composer.js'), from = src.indexOf('          const steps = team.steps.map('), to = src.indexOf("          stage('等待团队任务受理')", from);
  assert.ok(from > 0 && to > from);
  const env = { team: { steps: [{ memberId: 'm_code01aa', engine: 'codex', instruction: 'step' }, { engine: 'codex' }] }, M: { checkedExecutionMode: () => 'read-only' }, text: 'goal' };
  vm.runInNewContext(src.slice(from, to) + '\nthis.output = steps;', env);
  assert.equal(env.output[0].memberId, 'm_code01aa'); assert.equal(env.output[1].memberId, null);
  assert.equal(env.output[0].text, 'step\n\n用户任务：\ngoal');
});
test('proposal parser preserves member mapping instead of inferring it from engine or role', () => {
  const src = read('team-run.js'), from = src.indexOf('  function parse('), to = src.indexOf('  const enc =', from);
  assert.ok(from > 0 && to > from);
  const env = {}; vm.runInNewContext(src.slice(from, to) + '\nthis.parse = parse;', env);
  const value = env.parse(JSON.stringify({ steps: [{ engine: 'codex', memberId: 'm_code01aa' }, { engine: 'codex', role: 'Alice' }] }));
  assert.equal(value.steps[0].memberId, 'm_code01aa'); assert.equal(value.steps[1].memberId, null);
});
