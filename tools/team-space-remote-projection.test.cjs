'use strict';
// Pure projection of synthetic records; no server, credentials or remote service.
const test = require('node:test');
const assert = require('node:assert/strict');
const {projectSession} = require('../remote/lib/protocol.cjs');
const {projectSessionV2, projectIndex} = require('../remote/lib/protocol-v2.cjs');

for (const [name, project] of Object.entries({v1: projectSession, v2: projectSessionV2, index: projectIndex})) {
  test(name + ' does not upload new team-space identity or historical model metadata', () => {
    const identity = {spaceId: 'sp_private', spaceName: 'PRIVATE_SPACE', memberId: 'm_private', name: 'PRIVATE_MEMBER',
      sourceConnectionId: 'PRIVATE_SOURCE', sourceConnectionRevision: 7};
    const extra = {spaceId: identity.spaceId, memberId: identity.memberId, memberSnapshot: identity,
      spacePolicyVersion: 1, spaceBindingRevision: 7, definitionRevision: 2,
      definitionHistory: [{memberSnapshot: identity, project: 'C:/PRIVATE_FROZEN_FOLDER', definitionRevision: 1}],
      spaceHistory: [{...identity, from: '2026-11-01T00:00:00.000Z', to: null, reason: 'joined'}],
      resolvedModel: {model: 'PRIVATE_MODEL_EVIDENCE', source: 'catalog-current', at: '2026-11-01T00:00:00.000Z'}};
    const source = {id: 'session_fixture', title: 'Shared title', engine: 'codex', model: 'shared-model',
      project: 'C:/PRIVATE_FOLDER', ...extra,
      messages: [{id: 'message_fixture', role: 'agent', text: 'Shared answer', status: 'done', ...extra}]};
    const before = JSON.stringify(source), result = project(source), encoded = JSON.stringify(result);
    assert.equal(result.id, source.id);
    assert.equal(result.title, 'Shared title');
    assert.doesNotMatch(encoded, /PRIVATE_|sp_private|m_private|memberSnapshot|spaceHistory|resolvedModel|sourceConnectionRevision|spacePolicyVersion|spaceBindingRevision|definitionHistory|definitionRevision/);
    if (name !== 'index') { assert.equal(result.messages.length, 1); assert.equal(result.messages[0].text, 'Shared answer'); }
    assert.equal(JSON.stringify(source), before);
  });
}
