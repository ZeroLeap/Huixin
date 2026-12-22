'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {createAppServer} = require('../../app/lib/http');
const {createMemoryVault} = require('../../app/lib/model-sources');
const {createRelay} = require('../../app/lib/relay');
const {createBridge} = require('../bridge.cjs');
const {createRemoteServer} = require('../server.cjs');
const {projectMeta} = require('../lib/protocol-v2.cjs');

const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const memberId = 'm_coder01', peer = 'm_peer002';
const before = {model: 'initial', effort: 'low'}, after = {model: 'alternate', effort: 'high'};

async function fixture(t, shareMode = 'selected') {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'huixin-team-v21-'));
  const relay = createRelay({
    dataDir: path.join(dir, 'desktop'), noModelCalls: true, resolveEngines: () => [],
    modelSourceVault: createMemoryVault(), antigravityAccountVault: createMemoryVault(),
    skillRoots: [], mcpSources: [], integrationEnv: {}, libraryHome: dir, nativeHistory: {home: dir},
    schedules: {timer: false}, artifactTimer: false, projectMenu: {timer: false},
    harnessScanner: {scanHarnessesAsync: async () => [], peek: () => [], status: () => ({}),
      subscribe: () => () => {}, async close() {}},
  });
  const localAuthToken = 'local-fixture-' + 'x'.repeat(32), deviceToken = 'd'.repeat(48);
  const local = createAppServer({relay, port: 0, noModelCalls: true, authToken: localAuthToken});
  const remote = createRemoteServer({dataDir: path.join(dir, 'remote'), publicOrigin: 'http://127.0.0.1:0',
    insecureLocalTest: true, deviceToken, mobileToken: 'm'.repeat(48)});
  let bridge;
  t.after(async () => {
    await bridge?.stop();
    for (const server of [local, remote]) if (server.listening) await new Promise(resolve => server.close(resolve));
    await relay.close();
    assert.equal(path.dirname(path.resolve(dir)), path.resolve(os.tmpdir()));
    assert.match(path.basename(dir), /^huixin-team-v21-/);
    await fs.rm(dir, {recursive: true, force: true});
  });

  // Use the real desktop HTTP and persistence paths, without engine discovery or model requests.
  relay.listEngines = async () => [{id: 'codex', found: true, models: [
    {id: before.model, efforts: [before.effort]},
    {id: after.model, supportedEfforts: [{id: after.effort, description: 'PRIVATE_CATALOG'}]},
  ]}];
  relay.listProjects = () => ({projects: [{id: 'p_fixture', path: dir, label: 'Fixture'}]});
  relay.getSettings = () => ({defaultEngine: 'codex'});
  const {space} = relay.createSpace({name: '开发组', folders: [dir], mode: 'mention', members: [
    {id: memberId, name: '开发', role: '后端', engine: 'codex', brief: 'PRIVATE_BRIEF', ...before},
    {id: peer, name: '审查', role: '审查员', engine: 'codex', ...before},
  ]});
  const {space: other} = relay.createSpace({name: 'OTHER_SPACE', folders: [dir]});
  const base = {engine: 'codex', project: dir, executionMode: 'project'};
  const group = relay.createSession({...base, spaceId: space.id});
  const sibling = relay.createSession({...base, spaceId: space.id, memberId, ...before});
  const personal = relay.createSession(base);
  relay.patchSession(group.id, {memberModels: {[memberId]: before, [peer]: before}});
  group.memberModels[peer].sourceConnectionId = 'PRIVATE_SOURCE';
  group.memberModels[peer].sourceConnectionRevision = 3;
  // Mirror the ownership links produced by ensureGroupLane, without running an agent.
  const lane = relay.createSession({...base, spaceId: space.id, memberId, parentSessionId: group.id, ...before});
  lane.groupLane = {parentSessionId: group.id, memberId};
  group.groupLanes = {[memberId]: lane.id};
  const patches = [];
  let leaked = false;
  local.on('request', req => {
    if (req.headers['x-huixin-token'] !== localAuthToken || req.headers.authorization) leaked = true;
    if (req.method === 'PATCH') patches.push(req.url);
  });
  remote.on('request', req => {
    if (req.headers['x-huixin-token'] || JSON.stringify(req.headers).includes(localAuthToken)) leaked = true;
  });
  await listen(local);
  await listen(remote);
  const origin = remote.remote.publicOrigin, localUrl = 'http://127.0.0.1:' + local.address().port;
  bridge = createBridge({serverUrl: origin, localUrl,
    insecureLocalTest: true, localAuthToken, deviceToken, shareMode, syncDebounceMs: 0,
    sessionIds: [group.id, personal.id], journalPath: path.join(dir, 'journal.json')});
  await bridge.tick();
  let appToken;
  async function call(route, body, expected = 200, token = appToken) {
    const response = await fetch(origin + '/remote/' + route, {
      headers: {'content-type': 'application/json', ...(token ? {Authorization: 'Bearer ' + token} : {})},
      ...(body === undefined ? {} : {method: 'POST', body: JSON.stringify(body)}),
    });
    const data = await response.json();
    assert.equal(response.status, expected, route + ' ' + (data.error?.code || data.error || response.status));
    return data;
  }
  const {code} = await call('device/pairing', {}, 200, deviceToken);
  ({appToken} = await call('app/pair', {code, platform: 'android'}));
  const detail = async () => (await call('app/sessions/' + group.id)).session;
  const row = await detail();
  const command = {type: 'setMemberModel', clientRequestId: 'change_model', sessionId: group.id,
    generation: row.generation, expectedRev: row.rev, spaceId: space.id, spaceRevision: space.revision, memberId, ...after};
  async function desktopPatch(guard = {}, patch = {}) {
    const response = await fetch(localUrl + '/api/sessions/' + group.id + '?compact=1', {
      method: 'PATCH', headers: {'content-type': 'application/json', Origin: localUrl, 'X-Huixin-Token': localAuthToken},
      body: JSON.stringify({memberModels: {[memberId]: after}, expectedMemberModel: {
        generation: command.generation, expectedRev: row.rev, spaceId: space.id,
        spaceRevision: space.revision, engine: 'codex', ...guard,
      }, ...patch}),
    });
    await response.arrayBuffer();
    return response.status;
  }
  async function switchToLegacy() {
    await bridge.stop();
    bridge = createBridge({serverUrl:origin, localUrl, insecureLocalTest:true, localAuthToken, deviceToken,
      sessionIds:[personal.id], journalPath:path.join(dir, 'journal.json')});
    await bridge.tick();
  }
  return {relay, local, bridge, space, other, group, sibling, lane, patches, command, call, detail, desktopPatch, switchToLegacy,
    device: (route, body) => call('device/' + route, body, 200, deviceToken),
    submit: (patch = {}, status = 202) => call('app/commands', {...command, ...patch}, status),
    checkAuth: () => assert.equal(leaked, false, 'credentials must stay bound to their intended hop')};
}

test('large team directories stay within the metadata budget and never split a roster', () => {
  const members = Array.from({length:12}, (_, i) => ({
    id:'m_' + String(i).padStart(6,'0'), name:'测'.repeat(24), role:'试'.repeat(24), engine:'codex', model:'模'.repeat(120),
  }));
  const spaces = Array.from({length:200}, (_, i) => ({id:'sp_' + i, members, name:'演示', revision:1}));
  const meta = projectMeta({spaces});
  assert.equal(meta.spacesTruncated, true);
  assert.ok(meta.spaces.length > 0 && meta.spaces.length < 200);
  assert.ok(meta.spaces.every(s => s.members.length === members.length));
  assert.ok(Buffer.byteLength(JSON.stringify({meta,workbenchEnabled:true})) <= 1048576);
  assert.deepEqual(projectMeta(meta), meta);
});

test('selected sharing sends only linked spaces, safe member fields and model choices', async t => {
  const f = await fixture(t);
  const meta = await f.call('app/meta');
  assert.deepEqual(meta.spaces.map(s => s.id), [f.space.id]);
  assert.equal(meta.spaces[0].revision, f.space.revision);
  assert.equal(meta.spaces[0].members.find(m => m.id === memberId).duty, '后端');
  assert.deepEqual(meta.engines[0].models.find(m => m.id === after.model).efforts, ['high']);
  const {sessions} = await f.call('app/sessions?spaceId=' + f.space.id);
  assert.deepEqual(sessions.map(s => s.id), [f.group.id]);
  assert.equal(sessions[0].sessionKind, 'group');
  assert.equal(sessions[0].spaceId, f.space.id);
  assert.equal(sessions[0].memberModels, undefined);
  const row = await f.detail();
  assert.deepEqual(row.memberModels, {[memberId]: before, [peer]: before});
  assert.doesNotMatch(JSON.stringify({meta, sessions, row}), /PRIVATE_|OTHER_SPACE|huixin-team-v21-|sourceConnection|folders/);
  await f.call('app/sessions/' + f.sibling.id, undefined, 404);

  // An older or malformed bridge must not bypass projection on the receiving side.
  meta.spaces[0].folders = ['PRIVATE_FOLDER'];
  meta.spaces[0].members[0].brief = 'PRIVATE_BRIEF';
  row.memberModels[peer].sourceConnectionId = 'PRIVATE_SOURCE';
  await f.device('meta', meta);
  await f.device('sessions/' + row.id, {capturedAt: new Date().toISOString(), session: {...row, messages: []}});
  const reloaded = await f.detail();
  assert.deepEqual(reloaded.memberModels, {[memberId]: before, [peer]: before});
  assert.doesNotMatch(JSON.stringify([await f.call('app/meta'), reloaded]), /PRIVATE_|sourceConnection|folders/);
  f.checkAuth();
});

test('an explicit switch to v1-only removes the previous all-session App mirror', async t => {
  const f = await fixture(t, 'all');
  await f.device('disconnect', {});
  assert.ok((await f.call('app/meta')).spaces.length, 'ordinary offline reading is preserved');
  await f.switchToLegacy();
  assert.deepEqual((await f.call('app/meta')).spaces, []);
  assert.deepEqual((await f.call('app/sessions')).sessions, []);
  await f.call('app/sessions/' + f.group.id, undefined, 404);
  assert.equal((await f.submit({}, 409)).error.code, 'stale_generation');
});

test('only shared member activity changes the directory, and approval takes precedence', async t => {
  const f = await fixture(t, 'all');
  const memberStatus = async () => (await f.call('app/meta')).spaces.find(s => s.id === f.space.id).members;
  f.sibling.busy = true;
  f.relay.touchSession(f.sibling);
  await f.bridge.tick();
  assert.deepEqual((await memberStatus()).map(m => m.status), ['running','unknown']);
  f.lane.messages.push({id:'wait',role:'agent',status:'streaming',approvals:[{id:'approval',status:'pending'}]});
  f.relay.touchSession(f.lane);
  await f.bridge.tick();
  assert.deepEqual((await memberStatus()).map(m => m.status), ['waiting','unknown']);
});

test('setMemberModel updates one member in one conversation, with a single write across retries', async t => {
  const f = await fixture(t, 'all');
  assert.ok((await f.call('app/meta')).spaces.some(s => s.id === f.other.id));
  const {session} = await f.call('app/sessions/' + f.sibling.id);
  assert.equal(session.sessionKind, 'member');
  assert.equal(session.memberId, memberId);
  const wrongMember = await f.submit({sessionId: session.id, generation: session.generation,
    expectedRev: session.rev, memberId: peer}, 403);
  assert.equal(wrongMember.error.code, 'member_not_shared');
  const {session: lane} = await f.call('app/sessions/' + f.lane.id);
  assert.equal(lane.sessionKind, 'lane');
  const child = await f.submit({sessionId: lane.id, generation: lane.generation, expectedRev: lane.rev}, 403);
  assert.equal(child.error.code, 'invalid_member_target');
  const {command} = await f.submit();
  assert.equal(command.status, 'queued');
  assert.equal((await f.submit({}, 200)).command.id, command.id);
  assert.equal((await f.submit(before, 409)).error.code, 'idempotency_conflict');
  await f.bridge.tick();
  const receipt = (await f.call('app/commands/' + command.id)).command;
  assert.equal(receipt.status, 'succeeded');
  assert.deepEqual((await f.submit({}, 200)).command, receipt);
  assert.deepEqual(f.patches, ['/api/sessions/' + f.group.id + '?compact=1']);
  assert.deepEqual((await f.detail()).memberModels, {[memberId]: after, [peer]: before});
  assert.deepEqual(f.relay.getSession(f.group.id).memberModels[memberId], after);
  assert.equal(f.relay.getSession(f.lane.id).model, after.model);
  assert.deepEqual(f.relay.getSession(f.sibling.id).memberModels[memberId], before);
  assert.equal(f.relay.listSpaces().spaces.find(s => s.id === f.space.id).members[0].model, before.model);
  f.checkAuth();
});

test('member commands reject unknown fields, other scopes, stale versions and unsupported model choices before leasing', async t => {
  const f = await fixture(t);
  for (const [patch, status, code] of [
    [{sourceConnectionId: 'forbidden'}, 400, 'invalid_fields'],
    [{memberId: '__proto__'}, 400, 'invalid_memberId'],
    [{memberId: 'm_missing'}, 403, 'member_not_shared'],
    [{spaceId: f.other.id}, 403, 'space_not_shared'],
    [{generation: 'stale'}, 409, 'stale_generation'],
    [{expectedRev: f.command.expectedRev + 1}, 409, 'stale_revision'],
    [{spaceRevision: f.space.revision + 1}, 409, 'stale_space_revision'],
    [{model: 'missing'}, 409, 'unknown_model'],
    [{effort: 'low'}, 409, 'unsupported_effort'],
  ]) assert.equal((await f.submit(patch, status)).error.code, code);
  await f.bridge.tick();
  assert.deepEqual(f.patches, []);
});

test('a desktop edit after bridge validation wins the race with a leased member change', async t => {
  const f = await fixture(t);
  const {command} = await f.submit();
  f.local.prependListener('request', req => {
    if (req.method === 'PATCH') f.relay.patchSession(f.group.id, {title: 'Updated locally'});
  });
  await f.bridge.tick();
  assert.equal(f.patches.length, 1);
  const receipt = (await f.call('app/commands/' + command.id)).command;
  assert.equal(receipt.status, 'failed');
  assert.equal(receipt.result.httpStatus, 409);
  assert.deepEqual(f.relay.getSession(f.group.id).memberModels[memberId], before);
});

test('the bridge checks for a revised space even when the session generation did not change', async t => {
  const f = await fixture(t);
  const {command} = await f.submit();
  f.relay.patchSpace(f.space.id, {name: '已更新'});
  await f.bridge.tick();
  const receipt = (await f.call('app/commands/' + command.id)).command;
  assert.equal(receipt.status, 'failed');
  assert.equal(receipt.result.code, 'stale_space_revision');
  assert.deepEqual(f.patches, []);
});

test('desktop independently rejects stale guards, mixed writes and a lane pointing at an unrelated conversation', async t => {
  const f = await fixture(t);
  assert.equal(await f.desktopPatch({spaceRevision: f.space.revision + 1}), 409);
  assert.equal(await f.desktopPatch({generation: 'stale'}), 409);
  assert.equal(await f.desktopPatch({engine: 'other'}), 403);
  assert.equal(await f.desktopPatch({spaceId: f.other.id}), 403);
  assert.equal(await f.desktopPatch({}, {executionMode: 'full'}), 400);
  assert.equal(await f.desktopPatch({}, {memberModels: {[memberId]: after, [peer]: after}}), 400);
  f.group.groupLanes[memberId] = f.sibling.id;
  assert.equal(await f.desktopPatch(), 409);
  assert.equal(f.relay.getSession(f.group.id).executionMode, 'project');
  assert.deepEqual(f.relay.getSession(f.group.id).memberModels[memberId], before);
  assert.equal(f.relay.getSession(f.sibling.id).model, before.model);
});
