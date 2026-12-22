'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const {createMemoryVault} = require('../../app/lib/model-sources');
const {createRelay} = require('../../app/lib/relay');
const {remoteSessionSummary} = require('../../app/lib/session-summary');
const {applyAdapterEvent, executionFromEvents, contextUsageFromEvent} = require('../../app/lib/turn-view');
const {projectIndex, projectSessionV2} = require('../lib/protocol-v2.cjs');
const {createBridge} = require('../bridge.cjs');
const {createRemoteServer} = require('../server.cjs');
const {migrateState} = require('../../app/lib/store');

test('a second restart never reclassifies an interrupted tool as an unstarted queue placeholder', () => {
  const options = {now:() => '2026-12-20T10:00:00.000Z'};
  const state = migrateState({sessions:{s:{id:'s',engine:'codex',rev:4,busy:true,messages:[
    {id:'a',role:'agent',status:'streaming',execution:{items:[{id:'item',type:'commandExecution',status:'inProgress'}]}},
  ]}}}, options);
  const rev = state.sessions.s.rev;
  const again = migrateState(state, options).sessions.s;
  assert.equal(again.rev, rev);
  assert.equal(again.messages[0].nativeExecutionEvidence?.state, 'unverified_after_restart');
  assert.equal(again.messages[0].executionEndConfirmation.verified, false);
  assert.equal(projectSessionV2(again).messages[0].execution.items[0].interrupted, true);
});

const time = seconds => new Date(Date.UTC(2026, 0, 1, 0, 0, seconds)).toISOString();
const agent = extra => ({id:'agent', role:'agent', status:'streaming', engine:'codex', ...extra});
const twice = messages => projectSessionV2(projectSessionV2({id:'s', messages}), true).messages;

test('unknown run and approval times stay unknown, including the gap before the next reply', () => {
  const previous = agent({status:'completed', startedAt:time(1)});
  const session = {id:'s', busy:true, lastActivityAt:time(4), messages:[previous]};
  assert.equal(projectIndex(session).runStartedAt, null);
  assert.equal(projectIndex(remoteSessionSummary(session)).runStartedAt, null);
  assert.equal(projectIndex({...session, runStartedAt:time(3)}).runStartedAt, time(3));
  const starting = projectIndex({id:'s', messages:[], status:'idle', taskStatus:'running', runStartedAt:time(3)});
  assert.equal(starting.status, 'running');
  assert.equal(starting.runStartedAt, time(3));
  session.messages.push(agent({id:'new', startedAt:'unknown', approvals:[{id:'old', status:'pending'},
    {id:'bogus', status:'pending', approvalRequestedAt:'123'}]}));
  for (const row of [projectIndex(session), projectIndex(remoteSessionSummary(session))]) {
    assert.equal(row.status, 'waiting');
    assert.equal(row.runStartedAt, null);
    assert.equal(row.approvalRequestedAt, null);
  }
});

test('context usage preserves real zero, unknown capacity and estimate flags but never source bindings', () => {
  const context = contextUsageFromEvent({type:'notification', method:'thread/tokenUsage/updated', params:{
    threadId:'PRIVATE_thread', turnId:'PRIVATE_turn', tokenUsage:{last:{totalTokens:0}},
  }}, {engine:'codex', protocol:'codex', nativeId:'PRIVATE_thread', turnId:'PRIVATE_turn', project:'PRIVATE_path',
    observedAt:time(1), sourceConnectionId:'PRIVATE_source', accountConnectionId:'PRIVATE_account'});
  const rows = twice([agent({contextUsage:context}),
    agent({id:'pi', contextUsage:{usedTokens:400, capacityTokens:1000, source:'pi_sdk_estimate', estimated:true,
      capacitySource:'mh_fallback', components:{raw:'PRIVATE_components'}, budget:{raw:'PRIVATE_budget'}}}),
    agent({id:'capacity', contextUsage:{usedTokens:-1, capacityTokens:1000, source:'PRIVATE_bad', observedAt:'PRIVATE_bad'}}),
    agent({id:'unavailable', contextUsage:{usedTokens:500, capacityTokens:800, unavailable:true}}),
    agent({id:'invalid', contextUsage:{usedTokens:1.2, capacityTokens:'1000'}}),
    {id:'user', role:'user', contextUsage:context},
  ]);
  assert.equal(rows[0].contextUsage.usedTokens, 0);
  assert.equal(rows[0].contextUsage.capacityTokens, null);
  assert.equal(rows[0].contextUsage.observedAt, time(1));
  assert.equal(rows[0].contextUsage.source, 'codex_last_usage');
  assert.equal(rows[1].contextUsage.estimated, true);
  assert.equal(rows[1].contextUsage.capacitySource, 'mh_fallback');
  assert.equal(rows[2].contextUsage.usedTokens, null);
  assert.equal(rows[2].contextUsage.capacityTokens, 1000);
  assert.equal(rows[3].contextUsage.usedTokens, null);
  assert.equal(rows[3].contextUsage.unavailable, true);
  assert.equal(rows[4].contextUsage, undefined);
  assert.equal(rows[5].contextUsage, undefined);
  assert.doesNotMatch(JSON.stringify(rows), /PRIVATE|nativeSessionId|turnId|sourceConnection|accountConnection/);
});

test('v2 stopped tools and plans do not restart on reprojection, completed items stay complete', () => {
  const items = ['interrupted','cancelled','canceled','aborted','running','done','failed'].map(status => ({id:status, status}));
  const execution = {items, plan:{steps:[{step:'check', status:'in_progress'}]}};
  const [live, stopped] = twice([agent({execution}), agent({id:'stopped', status:'interrupted', execution})]);
  for (const item of live.execution.items.slice(0,4)) {
    assert.equal(item.status, 'failed');
    assert.equal(item.interrupted, true);
  }
  assert.equal(live.execution.items[4].status, 'inProgress');
  assert.equal(live.execution.plan[0].status, 'in_progress');
  assert.equal(stopped.execution.plan[0].status, 'pending');
  assert.equal(stopped.execution.items[4].interrupted, true);
  assert.equal(stopped.execution.items[5].status, 'completed');
  assert.equal(stopped.execution.items[6].interrupted, undefined);
  assert.ok(!stopped.execution.items.some(i => i.status === 'inProgress'));
});

test('Codex output keeps the head locally and newest 2000 characters after streaming and final snapshots', () => {
  const events = [], scope = {threadId:'t', turnId:'u'};
  const emit = (method, params) => applyAdapterEvent(events, {type:'notification', method, params:{...scope, ...params}});
  function check(tail) {
    const execution = executionFromEvents('codex', events, scope, 'codex');
    assert.ok(execution.items[0].output.startsWith('HEAD'));
    assert.ok(execution.items[0].output.length <= 8000);
    const item = twice([agent({execution})])[0].execution.items[0];
    assert.equal(item.output, tail);
    assert.equal(item.outputTruncated, true);
  }
  const delta = text => emit('item/commandExecution/outputDelta', {itemId:'cmd', delta:text});
  delta('HEAD' + 'x'.repeat(65536));
  delta('A'.repeat(2000));
  delta('B'.repeat(250));
  assert.equal(events.length, 1);
  assert.ok(events[0].params.delta.length <= 65536);
  check('A'.repeat(1750) + 'B'.repeat(250));
  emit('item/completed', {item:{id:'cmd', type:'commandExecution', aggregatedOutput:'HEAD' + 'y'.repeat(10000) + 'C'.repeat(2000)}});
  check('C'.repeat(2000));
});

test('approval times survive bridge updates, partial resolution, activity and a relay restart', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mh-telemetry-'));
  let now = time(1);
  const relay = createRelay({dataDir:path.join(dir,'local'), noModelCalls:true, now:() => now, resolveEngines:() => [],
    modelSourceVault:createMemoryVault(), antigravityAccountVault:createMemoryVault(), skillRoots:[], mcpSources:[],
    integrationEnv:{}, libraryHome:dir, nativeHistory:{home:dir}, schedules:{timer:false}, artifactTimer:false, projectMenu:{timer:false},
    harnessScanner:{scanHarnessesAsync:async () => [], peek:() => [], status:() => ({}), subscribe:() => () => {}, async close() {}}});
  const session = relay.createSession({engine:'codex', project:dir});
  const message = agent({startedAt:now, contextUsage:{usedTokens:5, capacityTokens:100, nativeSessionId:'PRIVATE'}});
  session.busy = true;
  session.messages.push(message, {role:'user', id:'steer'});
  const adapter = {};
  relay.jobs.set(session.id, {sessionId:session.id, agentMsgId:message.id, engine:'codex', protocol:'codex',
    nativeId:'PRIVATE', turnId:'turn', pendingApprovals:new Map(), adapter});
  const local = http.createServer((req, res) => {
    if (req.url.startsWith('/api/sessions?')) return res.end(JSON.stringify({sessions:[remoteSessionSummary(session)]}));
    if (req.url === '/api/sessions/' + session.id) return res.end(JSON.stringify(session));
    if (req.url === '/api/tasks') return res.end(JSON.stringify({tasks:[{sessionId:session.id, status:'running', startedAt:time(0)}]}));
    res.writeHead(404).end('{}');
  });
  const options = {deviceToken:'D'.repeat(48), mobileToken:'M'.repeat(48), publicOrigin:'http://127.0.0.1:0',
    insecureLocalTest:true, dataDir:path.join(dir,'remote')};
  const listen = server => new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  const close = server => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); });
  let server = createRemoteServer(options), bridge;
  t.after(async () => {
    await bridge?.stop();
    await close(server);
    await close(local);
    relay.jobs.clear();
    await relay.close();
    assert.equal(path.dirname(path.resolve(dir)), path.resolve(os.tmpdir()));
    assert.match(path.basename(dir), /^mh-telemetry-/);
    await fs.rm(dir, {recursive:true, force:true});
  });
  await Promise.all([listen(local), listen(server)]);
  bridge = createBridge({serverUrl:server.remote.publicOrigin, localUrl:'http://127.0.0.1:' + local.address().port,
    deviceToken:options.deviceToken, insecureLocalTest:true, sessionIds:[session.id], journalPath:path.join(dir,'journal.json'),
    shareMode:'selected', syncDebounceMs:0});
  const call = async (route, token, body) => {
    const response = await fetch(server.remote.publicOrigin + '/remote/' + route, {
      headers:{...(token ? {Authorization:'Bearer ' + token} : {}), 'Content-Type':'application/json'},
      ...(body ? {method:'POST',body:JSON.stringify(body)} : {}),
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  await bridge.tick();
  const {code} = await call('device/pairing', options.deviceToken, {});
  const {appToken} = await call('app/pair', null, {code});
  const overview = () => call('app/overview',appToken);
  assert.equal((await overview()).running[0].startedAt, time(0));
  const ask = id => relay._waitApproval(session.id, 'codex', {id, params:{threadId:'PRIVATE', turnId:'turn'}}, adapter);
  now = time(2);
  const first = ask('one');
  now = time(3);
  const second = ask('two');
  now = time(4);
  relay.touchSession(session);
  await bridge.tick();
  assert.equal((await overview()).attention[0].at, time(2));
  relay.respondApproval(session.id, message.approvals[0].id, 'reject');
  await first;
  message.contextUsage.usedTokens = 15;
  await bridge.tick();
  await close(server);
  server = createRemoteServer(options);
  await listen(server);
  assert.equal((await overview()).attention[0].at, time(3));
  const page = await call('app/sessions/' + session.id, appToken);
  assert.equal(page.session.runStartedAt, time(0));
  assert.equal(page.session.approvalRequestedAt, time(3));
  assert.equal(page.messages[0].startedAt, time(1));
  assert.deepEqual(page.messages[0].approvals.map(c => c.approvalRequestedAt), [time(2), time(3)]);
  assert.equal(page.messages[0].contextUsage.usedTokens, 15);
  assert.doesNotMatch(JSON.stringify(page), /PRIVATE/);
  relay.respondApproval(session.id, message.approvals[1].id, 'reject');
  await second;
  assert.equal(projectIndex(remoteSessionSummary(session)).approvalRequestedAt, null);
});
