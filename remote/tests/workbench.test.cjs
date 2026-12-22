'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {createRemoteServer} = require('../server.cjs');
const {createAppV2} = require('../lib/app-v2-server.cjs');
const {projectWorkbench} = require('../lib/workbench.cjs');
const {readRemoteWorkbench} = require('../../app/lib/remote-workbench');
const {createAppServer} = require('../../app/lib/http');
const {createAgentMemory} = require('../../app/lib/agent-memory');
const {attachSkillsMcp} = require('../../app/lib/skills-mcp');

const stamp = () => new Date().toISOString();
const sampleTime = '2026-11-14T08:00:00.000Z';
const fixture = {
  quota: {fetchedAt:sampleTime, accounts:[{
    engine:'codex', email:'private@example.invalid', accountId:'private', available:true, fetchedAt:sampleTime,
    windows:[{kind:'primary', name:'private', remainingPercent:0, usedPercent:100, windowDurationMins:300,
      resetsAtIso:sampleTime, description:'private', tokensUsed:12000}],
  }]},
  schedules:[{
    id:'sch_mjlja882_ab1c2d', name:'private', enabled:true, prompt:'private', project:'C:\\private',
    schedule:{kind:'weekly', time:'08:00', days:[0,3,6], command:'private'},
    nextRunAt:sampleTime, lastRun:{at:sampleTime, status:'interrupted', error:'private', sessionId:'private'},
  }],
  memory:{pendingCount:2, approvedCount:7, facts:[{key:'private', value:'private'}]},
  skills:{total:5, enabled:3, groups:[{name:'private', path:'/private'}]},
  mcp:{total:2, enabled:1, blocked:1, servers:[{command:'private', envRefs:['private']}]},
};

async function temporary(t, beforeRemove) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mh-workbench-'));
  t.after(async () => {
    await beforeRemove?.();
    assert.equal(path.dirname(path.resolve(dir)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(dir).startsWith('mh-workbench-'));
    await fs.rm(dir, {recursive:true, force:true});
  });
  return dir;
}

test('workbench projects bounded, idempotent counts, quota windows and schedule times without user strings', () => {
  const publicView = projectWorkbench(fixture);
  assert.deepEqual(projectWorkbench(publicView), publicView);
  assert.doesNotMatch(JSON.stringify(publicView), /private|tokensUsed|accountId|sessionId|prompt/);
  assert.equal(publicView.quota.accounts[0].windows[0].remainingPercent, 0);
  assert.equal(publicView.quota.accounts[0].windows[0].resetsAtIso, sampleTime);
  assert.equal(publicView.schedules[0].id, fixture.schedules[0].id);
  assert.equal(publicView.schedules[0].lastRun.status, 'interrupted');
  assert.deepEqual(publicView.schedules[0].schedule.days, [0,3,6]);
  assert.deepEqual(publicView.memory, {pendingCount:2, approvedCount:7});
  assert.equal(publicView.mcp.blocked, 1);
  const invalid = projectWorkbench({
    quota:{accounts:[{engine:'private'}, {engine:'codex', available:true,
      windows:Array(60).fill({kind:'private', remainingPercent:200, resetsAtIso:'private'})}]},
    schedules:Array(101).fill({id:'private', enabled:'true', schedule:{time:'private'}, nextRunAt:'private'}),
    memory:{pendingCount:'private', approvedCount:-1}, mcp:{total:['private']},
  });
  assert.doesNotMatch(JSON.stringify(invalid), /private/);
  assert.equal(invalid.schedules.length, 100);
  assert.equal(invalid.quota.accounts[0].windows.length, 32);
  assert.equal(invalid.quota.accounts[0].windows[0].remainingPercent, null);
  assert.deepEqual(invalid.memory, {pendingCount:null, approvedCount:null});
});

test('desktop reads registered counts and committed memory, with no provider call or schedule reconciliation', async t => {
  const dir = await temporary(t);
  const relay = {store:{state:{schedules:{one:fixture.schedules[0]}}}, _quotaCache:{data:fixture.quota}};
  attachSkillsMcp(relay, {dataDir:dir, libraryHome:dir, skillRoots:[], mcpSources:[], integrationEnv:{}});
  await fs.writeFile(path.join(dir, 'skills-imported.json'), JSON.stringify({skills:[
    {name:'private', enabled:true}, {name:'disabled', enabled:false},
  ]}));
  await fs.writeFile(path.join(dir, 'mcp-imported.json'), JSON.stringify({servers:[
    {name:'private', command:'private', runtimeBlocked:true},
  ]}));
  const changes = [];
  relay.agentMemory = createAgentMemory({dataDir:dir, onChange:info => changes.push(info)});
  const base = '/api/memory/facts/';
  const fact = await relay.agentMemory.dispatch('POST', base + 'create', {scope:'global', key:'格式', value:'private'});
  await relay.agentMemory.dispatch('POST', base + 'approve', {id:fact.id, expectedRevision:fact.revision});
  await relay.agentMemory.dispatch('POST', base + 'create', {scope:'global', key:'语言', value:'private'});
  const before = await fs.readdir(dir);
  let sideEffects = 0;
  for (const key of ['getAccountQuota','listSchedules','listLibrary','scanSkills','detectMcp']) relay[key] = () => ++sideEffects;
  const data = await readRemoteWorkbench(relay);
  assert.equal(sideEffects, 0);
  assert.deepEqual(await fs.readdir(dir), before);
  assert.equal(changes.length, 3);
  assert.deepEqual(data.memory, {pendingCount:1, approvedCount:1});
  assert.equal(data.skills.total, 2);
  assert.equal(data.skills.enabled, 1);
  assert.equal(data.mcp.blocked, 1);
  assert.equal(data.quota.accounts[0].windows[0].remainingPercent, 0);
  assert.deepEqual(data.schedules, projectWorkbench(fixture).schedules);
  assert.doesNotMatch(JSON.stringify(data), /private/);

  await fs.writeFile(path.join(dir, 'agent-memory.json'), '{invalid');
  await fs.writeFile(path.join(dir, 'skills-imported.json'), '{invalid');
  relay.agentMemory = createAgentMemory({dataDir:dir});
  relay._quotaCache.data = {accounts:[], fetchedAt:null};
  const partial = await readRemoteWorkbench(relay);
  assert.equal(partial.memory, null);
  assert.equal(partial.skills, null);
  assert.equal(partial.quota, null);
  assert.deepEqual(partial.schedules, data.schedules);
});

const deviceToken = 'fixture_device_' + 'D'.repeat(40);
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
async function close(server) {
  if (!server.listening) return;
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
}
async function setup(t) {
  let server;
  // close() flushes the App registry. Drain it before removing the fixture.
  const dir = await temporary(t, () => server && close(server));
  const options = {deviceToken, mobileToken:'fixture_mobile_' + 'M'.repeat(40), publicOrigin:'http://127.0.0.1:0',
    dataDir:path.join(dir, 'server'), insecureLocalTest:true};
  server = createRemoteServer(options);
  await listen(server);
  async function call(route, token, body, headers = {}) {
    const res = await fetch(server.remote.publicOrigin + '/remote/' + route, {
      method:body === undefined ? 'GET' : 'POST',
      headers:{Authorization:'Bearer ' + token, 'Content-Type':'application/json', ...headers},
      body:JSON.stringify(body),
    });
    return {status:res.status, data:await res.json()};
  }
  const device = (route, body, headers) => call('device/' + route, deviceToken, body, headers);
  const snapshot = headers => device('snapshot', {capturedAt:stamp(), sessions:[]}, headers);
  assert.equal((await snapshot()).status, 200);
  const code = (await device('pairing', {})).data.code;
  const pair = await call('app/pair', '', {code});
  assert.equal(pair.status, 200);
  const token = pair.data.appToken;
  const app = (route = 'workbench', body) => call('app/' + route, token, body);
  const index = mode => device('index', {capturedAt:stamp(), sessions:[]}, {'X-Huixin-Share-Mode':mode});
  async function enable() {
    assert.equal((await index('all')).status, 200);
    return device('meta', {meta:{}, workbenchEnabled:true});
  }
  const publish = (extra = {}) => device('workbench', {capturedAt:stamp(), shareMode:'all', workbench:fixture, ...extra});
  async function restart() {
    await close(server);
    server = createRemoteServer(options);
    await listen(server);
  }
  return {dir, token, app, call, device, snapshot, index, enable, publish, restart, get origin() {return server.remote.publicOrigin;}};
}

test('workbench requires a paired app, explicit all-session grant and fresh snapshot, publishes changes only for new data', async t => {
  const f = await setup(t);
  assert.equal((await f.call('app/workbench', deviceToken)).status, 401);
  assert.equal((await f.call('device/workbench', f.token, {})).status, 401);
  assert.deepEqual((await f.app()).data, {available:false});
  assert.equal((await f.publish()).status, 409);
  await f.index('selected');
  await f.device('meta', {meta:{}, workbenchEnabled:true});
  assert.equal((await f.publish()).status, 409);
  assert.equal((await f.enable()).status, 200);
  assert.equal((await f.publish({shareMode:'selected'})).status, 409);
  await f.enable();
  assert.equal((await f.publish({capturedAt: new Date(0).toISOString()})).status, 400);
  assert.equal((await f.publish({private:true})).status, 400);
  assert.equal((await f.publish({workbench:'private'})).status, 400);
  const since = (await f.app('changes')).data.cursor;
  const update = f.app('changes?wait=1&since=' + since);
  assert.equal((await f.publish()).status, 200);
  assert.deepEqual((await update).data.changes, [{kind:'workbench',id:''}]);
  const {available, capturedAt, ...snapshot} = (await f.app()).data;
  assert.equal(available, true);
  assert.ok(Number.isFinite(Date.parse(capturedAt)));
  assert.deepEqual(snapshot, projectWorkbench(fixture));
  assert.equal((await f.publish()).status, 200);
  assert.equal((await f.app('changes')).data.cursor, since + 1);
  assert.doesNotMatch(JSON.stringify((await f.app('meta')).data), /workbench|private/);
  assert.equal((await f.app('workbench', {enabled:true})).status, 404);
  assert.equal((await f.app('commands', {type:'reviewMemory', clientRequestId:'fixture'})).status, 400);
  const list = await fs.readdir(path.join(f.dir, 'server', 'mirror'));
  assert.ok(!list.includes('workbench.json'));
  await f.restart();
  assert.deepEqual((await f.app()).data, {available:false});
});

test('workbench withdraws on selected scope, disconnect, legacy snapshots, metadata downgrade or app revocation', async t => {
  const f = await setup(t);
  for (const revoke of [() => f.index('selected'), () => f.device('meta', {}), () => f.snapshot(), () => f.device('disconnect', {})]) {
    await f.enable();
    assert.equal((await f.publish()).status, 200);
    await f.snapshot({'X-Huixin-Workbench':'1'});
    assert.equal((await f.app()).data.available, true);
    const since = (await f.app('changes')).data.cursor;
    assert.equal((await revoke()).status, 200);
    assert.deepEqual((await f.app()).data, {available:false});
    assert.ok((await f.app('changes?since=' + since)).data.changes.some(c => c.kind === 'workbench'));
    assert.equal((await f.publish()).status, 409);
  }
  await f.enable();
  await f.publish();
  const id = (await f.device('apps')).data.apps[0].id;
  const revoke = await fetch(f.origin + '/remote/device/apps/' + id, {method:'DELETE', headers:{Authorization:'Bearer ' + deviceToken}});
  assert.equal(revoke.status, 200);
  assert.equal((await f.app()).status, 401);
});

test('authenticated desktop HTTP + bridge publish only with explicit all-session opt-in', async t => {
  const f = await setup(t);
  let reads = 0;
  const relay = {
    _backendServices:true, store:{dataDir:path.join(f.dir, 'desktop'), state:{schedules:{one:fixture.schedules[0]}}},
    listSessions:() => ({sessions:[]}), listEngines:() => [], getSettings:() => ({}),
    listProjects:() => ({projects:[]}), listSpaces:() => ({spaces:[]}),
    listTasks:() => ({tasks:[]}), listWorkflows:() => ({workflows:[]}),
    _quotaCache:{data:fixture.quota}, agentMemory:{summary:async () => fixture.memory},
    librarySummary:() => {reads++; return {skills:fixture.skills, mcp:fixture.mcp};},
  };
  const authToken = 'fixture_local_' + 'L'.repeat(40);
  const desktop = createAppServer({port:0, relay, authToken, noModelCalls:true, publicDir:path.resolve(__dirname, '../../v05'),
    remoteInsecureLocalTest:true, remotePollMs:100000, remoteKeyring:{}});
  await listen(desktop);
  const origin = 'http://127.0.0.1:' + desktop.address().port;
  const post = async (route, body) => {
    const res = await fetch(origin + '/api/remote/' + route, {
      method:'POST', headers:{Origin:origin, 'X-Huixin-Token':authToken, 'Content-Type':'application/json'},
      body:JSON.stringify(body),
    });
    return {status:res.status, data:await res.json()};
  };
  try {
    const endpoint = origin + '/api/remote/workbench';
    assert.equal((await fetch(endpoint)).status, 401);
    assert.equal((await fetch(endpoint, {headers:{Origin:'https://wrong.invalid','X-Huixin-Token':authToken}})).status, 403);
    const config = {serverUrl:f.origin, deviceToken, shareMode:'all'};
    assert.equal((await post('connect', {...config, shareMode:'selected', sessionIds:['fixture'], workbench:true})).status, 400);
    assert.equal((await post('connect', config)).status, 200);
    assert.deepEqual((await f.app()).data, {available:false});
    assert.equal(reads, 0);
    const result = await post('connect', {...config, workbench:true});
    assert.equal(result.status, 200);
    assert.equal(result.data.workbench, true);
    assert.equal(reads, 1);
    const {available, capturedAt, ...view} = (await f.app()).data;
    assert.equal(available, true);
    assert.ok(Number.isFinite(Date.parse(capturedAt)));
    assert.deepEqual(view, projectWorkbench(fixture));
    assert.equal((await post('disconnect', {})).status, 200);
    assert.deepEqual((await f.app()).data, {available:false});
  } finally {await close(desktop);}
});

test('an in-flight workbench upload cannot restore a withdrawn grant after a reconnect', async t => {
  const dir = await temporary(t);
  let online = true;
  const api = createAppV2({dataDir:dir, options:{}, send() {}, body:req => req.payload, device:() => ({online})});
  api.observeDevice();
  const post = (route, payload) => api.deviceRoute({payload,headers:{'x-huixin-share-mode':'all'}}, {}, '/remote/device/' + route, 'POST');
  await post('index', {capturedAt:stamp(), sessions:[]});
  await post('meta', {meta:{}, workbenchEnabled:true});
  let finish;
  const pending = post('workbench', new Promise(resolve => { finish = resolve; }));
  online = false;
  api.observeDevice();
  online = true;
  api.observeDevice();
  await post('meta', {meta:{}, workbenchEnabled:true});
  finish({shareMode:'all', capturedAt:stamp(), workbench:fixture});
  await assert.rejects(pending, {status:409, message:'workbench_disabled'});
  const payload = {shareMode:'all', capturedAt:stamp(), workbench:fixture};
  await post('workbench', payload);
  const future = Date.now() + 60001;
  const clock = t.mock.method(Date, 'now', () => future);
  try {api.observeDevice();} finally {clock.mock.restore();}
  await assert.rejects(post('workbench', payload), {status:409, message:'workbench_disabled'});
  api.close();
});
