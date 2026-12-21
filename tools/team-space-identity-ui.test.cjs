'use strict';
// Pure VM execution of production identity/evidence helpers; no I/O beyond source reads.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../v05/js/agent-view.js'), 'utf8');
function fixture() {
  const space = { id: 'sp_a', members: [{ id: 'm_a', name: 'Current name', engine: 'codex' }] };
  const env = { MH: { spaces: { byId: id => id === space.id ? space : null, member: (sp, id) => sp && sp.members.find(member => member.id === id) } } };
  const from = source.indexOf('  function memberOf('), to = source.indexOf('  function headHtml(', from);
  assert.ok(from > 0 && to > from);
  vm.runInNewContext(source.slice(from, to) + '\nthis.read = memberOf; this.evidence = modelEvidence; this.label = modelEvidenceText;', env);
  return { ...env, space, session: { spaceId: space.id, memberId: 'm_a' } };
}
const snapshot = { spaceId: 'sp_a', memberId: 'm_a', name: 'Original name', role: 'Reviewer', engine: 'codex' };
test('frozen identity survives rename, deletion, moving and detached session', () => {
  const f = fixture(), msg = { memberSnapshot: snapshot, engine: 'codex' };
  f.space.members[0].name = 'Renamed';
  assert.equal(f.read(msg, f.session, null).name, 'Original name');
  f.space.members = [];
  assert.equal(f.read(msg, { spaceId: 'sp_other' }, null).name, 'Original name');
  assert.equal(f.read(msg, { spaceId: null }, null).name, 'Original name');
  assert.equal(f.read({}, {}, { memberSnapshot: snapshot }).role, 'Reviewer');
});
test('present null identity never borrows a session member or a conflicting task snapshot', () => {
  const f = fixture();
  for (const msg of [{ memberSnapshot: null }, { memberId: null }]) assert.equal(f.read(msg, f.session, { memberSnapshot: snapshot }), null);
  assert.equal(f.read({}, f.session, { memberSnapshot: null }), null);
  assert.equal(f.read({}, f.session, { memberId: null }), null);
  assert.equal(f.read({}, f.session, { input: { memberId: null } }), null);
});
test('only missing historical fields use a clearly marked current-profile fallback', () => {
  const f = fixture();
  assert.equal(f.read({}, f.session, {}).name, 'Current name');
  assert.equal(f.read({}, f.session, {}).legacy, true);
  assert.equal(f.read({ memberId: 'm_deleted' }, f.session, {}), null);
  assert.equal(f.read({ memberSnapshot: {} }, f.session, {}), null);
});
test('engine evidence outranks catalog and requested values across message/task projections', () => {
  const f = fixture();
  const msg = { requestedModel: 'requested', model: 'legacy', resolvedModel: { model: 'catalog', source: 'catalog-current', at: '2026-11-01T00:00:00Z' } };
  const task = { resolvedModel: { model: 'actual', source: 'engine-reported', at: '2026-11-01T00:00:01Z' } };
  assert.equal(f.evidence(msg, task).model, 'actual');
  assert.equal(f.label(f.evidence(msg, null)), 'catalog（发起时目录）');
  assert.equal(f.label(f.evidence(msg, task)), 'actual');
});
test('unknown/failed/unstarted records never display requested model as actual', () => {
  const f = fixture();
  for (const status of ['failed', 'interrupted', 'queued']) {
    const value = f.evidence({ status, requestedModel: 'requested', model: 'stale', resolvedModel: { model: null, source: 'unknown', at: null } });
    assert.equal(value.model, null); assert.equal(f.label(value), '模型未知');
  }
  assert.equal(f.evidence({ requestedModel: 'requested' }).model, null);
  assert.equal(f.evidence({ confirmedModel: 'confirmed', model: 'legacy' }).model, 'confirmed');
  assert.equal(f.evidence({ model: 'legacy' }, { confirmedModel: 'confirmed' }).model, 'confirmed');
});
test('identity and model evidence changes invalidate ended-message render signatures', () => {
  const env = { ENDED: new Set(['completed']) };
  const from = source.indexOf('  function fastHash('), to = source.indexOf('  function focusSelector(', from);
  assert.ok(from > 0 && to > from);
  vm.runInNewContext(source.slice(from, to) + '\nthis.sign = sig;', env);
  const msg = { status: 'completed', text: 'answer' }, before = env.sign(msg);
  msg.memberSnapshot = snapshot; assert.notEqual(env.sign(msg), before);
  const identity = env.sign(msg); msg.resolvedModel = { model: 'actual', source: 'engine-reported' };
  assert.notEqual(env.sign(msg), identity);
});

test('a handoff waiting for the parent thread names its recipient even beside a different task', () => {
  const f = fixture();
  const start = source.indexOf('  function groupHandoffHtml('), end = source.indexOf('  function groupNoticeHtml(', start);
  assert.ok(start > 0 && end > start);
  f.MH.spaces.avatar = () => '';
  f.MH.icon = f.MH.tile = () => '';
  f.MH.engineName = id => id;
  const env = { MH: f.MH, memberOf: f.read, esc: String };
  vm.runInNewContext(source.slice(start, end) + '\nthis.render = groupHandoffHtml;', env);
  const receipt = { taskId: 'review', groupTurn: {
    kind: 'handoff', fromMemberName: 'Reviewer', targetMemberId: 'm_a',
  } };
  const unrelated = { taskId: 'later', memberId: 'm_b', engine: 'other' };
  for (const next of [null, unrelated]) assert.match(env.render(receipt, next, f.session), /交给 <b>Current name<\/b>/);
  const related = { taskId: 'review', memberSnapshot: snapshot, engine: 'codex' };
  assert.match(env.render(receipt, related, f.session), /交给 <b>Original name<\/b>/);
});
