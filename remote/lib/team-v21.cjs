'use strict';
const {record, id, str, fail} = require('./protocol.cjs');

const list = value => Array.isArray(value) ? value : [];
const isSpace = value => id(value) && /^sp_[A-Za-z0-9_-]{1,100}$/.test(value);
const isMember = value => typeof value === 'string' && /^m_[a-z0-9]{6,24}$/.test(value);
const modelSpec = value => ({model:str(value.model, 200) || null, effort:str(value.effort, 80) || null});

// A role is the short, public job title. Never include the private brief,
// source bindings, allowed folders, resource profiles or definition history.
function projectSpaces(spaces) {
  return list(spaces).filter(s => isSpace(s?.id)).slice(0, 200).map(s => ({
    id:s.id, name:str(s.name, 48), color:typeof s.color === 'string' && /^#[a-f\d]{6}$/i.test(s.color) ? s.color : null,
    mode:['lead','relay','mention','free'].includes(s.mode) ? s.mode : null,
    revision:Number.isSafeInteger(s.revision) && s.revision > 0 ? s.revision : null,
    members:list(s.members).filter(m => isMember(m?.id) && id(m.engine)).slice(0, 12).map(m => ({
      id:m.id, name:str(m.name, 48), duty:str(m.role ?? m.duty, 48), engine:m.engine, ...modelSpec(m),
      status:['running','waiting','idle','offline'].includes(m.status) ? m.status : 'unknown',
    })),
  }));
}

// Raw desktop records have no sharing authority. The bridge supplies its
// filtered directory. The relay revalidates an already projected v2.1 row.
function teamBinding(s, options) {
  const space = list(options.spaces).find(t => t.id === s.spaceId);
  const wire = options.fromWire && ['group','member','lane'].includes(s.sessionKind);
  if ((!space && !wire) || !isSpace(s.spaceId)) return {spaceId:null, memberId:null, sessionKind:'personal'};
  const memberId = isMember(s.memberId) ? s.memberId : null;
  const lane = s.parentSessionId || s.groupLane || (wire && s.sessionKind === 'lane');
  return {spaceId:s.spaceId, memberId, sessionKind:lane ? 'lane' : memberId ? 'member' : 'group'};
}

function memberModels(s, options) {
  const space = list(options.spaces).find(t => t.id === s.spaceId);
  if (!isSpace(s.spaceId) || (!space && !options.fromWire) || !record(s.memberModels)) return {};
  const models = {};
  for (const [mid, value] of Object.entries(s.memberModels)) {
    if (!isMember(mid) || !record(value) || (s.memberId && s.memberId !== mid) || (space && !space.members.some(m => m.id === mid))) continue;
    models[mid] = modelSpec(value);
    if (Object.keys(models).length >= 12) break;
  }
  return models;
}

function applyMemberActivity(spaces, index) {
  // Only a shared lane or member conversation identifies a particular member.
  // An active group alone says nothing about the other members' activity.
  const active = new Map();
  for (const row of index) {
    if (!row.spaceId || !row.memberId || !['running','waiting'].includes(row.status)) continue;
    const key = row.spaceId + '/' + row.memberId;
    if (active.get(key) !== 'waiting') active.set(key, row.status);
  }
  for (const space of spaces) for (const member of space.members) {
    member.status = active.get(space.id + '/' + member.id) || member.status;
  }
}

function validateMemberCommand(c) {
  if (!isSpace(c.spaceId)) throw fail('invalid_spaceId');
  if (!isMember(c.memberId)) throw fail('invalid_memberId');
  if (!Number.isSafeInteger(c.expectedRev) || c.expectedRev < 0) throw fail('invalid_expectedRev');
  if (!Number.isSafeInteger(c.spaceRevision) || c.spaceRevision < 1) throw fail('invalid_spaceRevision');
  for (const [key, max] of [['model', 200], ['effort', 80]]) {
    const value = c[key];
    if (key === 'effort' && value == null) continue;
    if (typeof value !== 'string' || !value || value.length > max || value.trim() !== value || /[\x00-\x1f]/.test(value)) throw fail('invalid_' + key);
  }
}

function checkMemberTarget(c, session, meta) {
  const space = list(meta?.spaces).find(s => s.id === c.spaceId);
  if (!space || session.spaceId !== c.spaceId) throw fail('space_not_shared', 403);
  if (session.parentSessionId || session.workflowId || !['group','member'].includes(session.sessionKind)) throw fail('invalid_member_target', 403);
  if (session.rev !== c.expectedRev) throw fail('stale_revision', 409);
  if (space.revision !== c.spaceRevision) throw fail('stale_space_revision', 409);
  const member = space.members.find(m => m.id === c.memberId);
  if (!member || (session.memberId && session.memberId !== c.memberId)) throw fail('member_not_shared', 403);
  const engine = meta.engines.find(e => e.id === member.engine);
  if (!engine?.available) throw fail('engine_unavailable', 409);
  const model = engine.models.find(m => m.id === c.model);
  if (!model) throw fail('unknown_model', 409);
  if (c.effort != null && !model.efforts.includes(c.effort)) throw fail('unsupported_effort', 409);
  return member;
}

module.exports = {projectSpaces, teamBinding, memberModels, applyMemberActivity, validateMemberCommand, checkMemberTarget};
