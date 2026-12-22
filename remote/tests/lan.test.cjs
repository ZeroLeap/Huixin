'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const {X509Certificate} = require('node:crypto');
const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const {createLanControl, temporaryTls} = require('../../app/lib/remote-lan');
const {createBridge} = require('../bridge.cjs');

const host = '127.0.0.1';
const selected = {host, port:0, sessionIds:['shared']};
const listen = server => new Promise(resolve => server.listen(0, host, resolve));
const close = server => new Promise(resolve => {server.close(resolve); server.closeAllConnections();});

async function fixture(t, extra = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'huixin-lan-'));
  const sessions = ['shared', 'private'].map(id => ({id, engine:'codex', title:id, rev:1, messages:[]}));
  const patches = [], bridges = [];
  const local = http.createServer(async (req, res) => {
    const route = req.url.split('?')[0];
    let data;
    if (route === '/api/sessions') data = {sessions};
    else if (route === '/api/sessions/shared') {
      if (req.method === 'PATCH') {
        let body = '';
        for await (const part of req) body += part;
        patches.push(JSON.parse(body));
      }
      data = sessions[0];
    } else res.statusCode = 404;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(data || {}));
  });
  await listen(local);
  const manager = createLanControl({
    dataDir:dir, insecureLocalTest:true, localUrl:() => 'http://' + host + ':' + local.address().port,
    getSession(id) { if (id !== 'shared') throw Error('unavailable'); return sessions[0]; },
    createBridge(config) {
      const bridge = createBridge(config);
      bridges.push({bridge, config});
      return bridge;
    },
    pollMs:60000, ...extra,
  });
  t.after(async () => {
    await manager.close();
    await close(local);
    assert.equal(path.dirname(await fs.realpath(dir)), await fs.realpath(os.tmpdir()));
    assert.ok(path.basename(dir).startsWith('huixin-lan-'));
    await fs.rm(dir, {recursive:true, force:true});
  });
  return {manager, dir, bridges, patches};
}

// Trust only the synthetic leaf issued for this test, including its IP SAN.
function client(state, ca) {
  const expected = new X509Certificate(ca);
  assert.equal(expected.fingerprint256, state.fingerprint256);
  assert.equal(expected.checkIP(host), host);
  assert.ok(expected.verify(expected.publicKey));
  return (route, {token, body, headers} = {}) => new Promise((resolve, reject) => {
    const req = https.request(state.serverUrl, {
      path:route, ca, agent:false, method:body ? 'POST' : 'GET',
      headers:{'Content-Type':'application/json', ...(token ? {Authorization:'Bearer ' + token} : {}), ...headers},
    }, res => {
      let text = '';
      res.on('data', chunk => {text += chunk;});
      res.on('end', () => resolve({status:res.statusCode, body:JSON.parse(text)}));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(body && JSON.stringify(body));
  });
}

test('LAN stays off by default and rejects public, wildcard, loopback and unscoped listeners before binding', async t => {
  const {manager, bridges} = await fixture(t, {insecureLocalTest:false});
  assert.equal(manager.status().state, 'disconnected');
  await assert.rejects(manager.pairing(), /remote_not_connected/);
  for (const ip of ['0.0.0.0','::','::1','127.0.0.1','localhost','172.15.0.1','172.32.0.1','192.169.1.1','8.8.8.8','169.254.1.1','10.1.2.3:9']) {
    await assert.rejects(manager.connect({...selected, host:ip}), /invalid_lan_address/);
  }
  // Exercise both private range edges with an invalid port; never bind a real interface.
  for (const ip of ['10.0.0.1','172.16.0.1','172.31.255.254','192.168.1.1']) {
    await assert.rejects(manager.connect({...selected, host:ip, port:0}), /invalid_lan_port/);
  }
  await assert.rejects(manager.connect({...selected, host:'10.0.0.1', port:8791, sessionIds:[]}), /invalid_shared_sessions/);
  await assert.rejects(manager.connect({...selected, host:'10.0.0.1', port:8791, workbench:true}), /invalid_workbench_scope/);
  await assert.rejects(manager.connect({...selected, tls:{}}), /invalid_lan_connection/);
  assert.equal(bridges.length, 0);
});

test('LAN TLS exposes only App v2, including one-shot pairing, scoped sync, commands, idempotency and revocation', async t => {
  const tls = temporaryTls(host);
  const {manager, bridges, patches} = await fixture(t, {tls});
  const state = await manager.connect(selected);
  assert.ok(state.online);
  assert.equal(state.sharedCount, 1);
  assert.equal(state.ephemeral, false);
  assert.match(state.serverUrl, /^https:\/\/127\.0\.0\.1:\d+$/);
  await assert.rejects(manager.connect(selected), /lan_already_active/);
  const call = client(state, tls.cert);
  const {config, bridge} = bridges[0];
  assert.notEqual(config.serverUrl, state.serverUrl);
  assert.equal(config.shareMode, 'selected');
  assert.ok(!JSON.stringify(state).includes(config.deviceToken));
  assert.equal((await fetch(config.serverUrl + '/remote/app/overview')).status, 404);
  assert.equal((await fetch(config.serverUrl + '/remote/device/apps')).status, 401);
  for (const route of ['/api/settings','/mobile/','/remote/login','/remote/device/apps','/remote/app/../device/apps','/remote/app/%2e%2e/device/apps']) {
    assert.equal((await call(route, {token:config.deviceToken})).status, 404, route);
  }
  const overview = '/remote/app/overview';
  assert.equal((await call(overview, {headers:{Host:host + ':1'}})).status, 403);
  assert.equal((await call(overview, {headers:{Origin:'https://invalid.example'}})).status, 403);
  assert.equal((await call(overview)).status, 401);
  assert.equal((await call(overview, {token:config.deviceToken})).status, 401);
  const pairing = await manager.pairing();
  assert.match(pairing.code, /^[A-HJ-NP-Z2-9]{10}$/);
  assert.deepEqual(pairing.qr, {v:2, url:state.serverUrl, code:pairing.code, fingerprint256:state.fingerprint256});
  assert.ok(!JSON.stringify(pairing).includes(config.deviceToken));
  const pair = () => call('/remote/app/pair', {body:{code:pairing.code, platform:'android'}});
  const paired = await pair();
  assert.equal(paired.status, 200);
  assert.equal((await pair()).status, 401);
  const token = paired.body.appToken;
  assert.ok(/^mha_/.test(token));
  const list = await call('/remote/app/sessions', {token, headers:{Origin:state.serverUrl}});
  assert.deepEqual(list.body.sessions.map(s => s.id), ['shared']);
  assert.equal((await call('/remote/app/sessions/private', {token})).status, 404);
  const body = {clientRequestId:'lan_once', type:'setSession', generation:list.body.sessions[0].generation, sessionId:'shared', pinned:true};
  const queued = await call('/remote/app/commands', {token, body});
  assert.equal(queued.status, 202);
  await bridge.tick();
  assert.equal((await call('/remote/app/commands/' + queued.body.command.id, {token})).body.command.status, 'succeeded');
  assert.deepEqual(patches, [{pinned:true}]);
  await manager.disconnect();
  await assert.rejects(call(overview, {token}));
  // Broader sharing requires a fresh pairing even with the same TLS identity.
  const expanded = client(await manager.connect({host, port:0, shareMode:'all', workbench:true}), tls.cert);
  assert.equal(manager.status().workbenchError, 'workbench_unsupported');
  assert.equal((await expanded(overview, {token})).status, 401);
  assert.deepEqual((await manager.apps()).apps, []);
  await manager.disconnect();
  const next = client(await manager.connect(selected), tls.cert);
  const repeated = await next('/remote/app/commands', {token, body});
  assert.equal(repeated.status, 200);
  assert.equal(repeated.body.command.id, queued.body.command.id);
  assert.deepEqual(patches, [{pinned:true}]);
  assert.equal((await manager.apps()).apps.length, 1);
  await manager.revokeApp(paired.body.app.id);
  assert.equal((await next(overview, {token})).status, 401);
});

test('temporary LAN certificates rotate and the isolated mirror closes with the listener', async t => {
  const {manager, bridges, dir} = await fixture(t);
  const first = await manager.connect(selected);
  assert.equal(first.ephemeral, true);
  assert.match(first.fingerprint256, /^(?:[A-F0-9]{2}:){31}[A-F0-9]{2}$/);
  assert.equal((await manager.pairing()).fingerprint256, first.fingerprint256);
  await manager.disconnect();
  assert.deepEqual(await fs.readdir(dir), []);
  await assert.rejects(fetch(bridges[0].config.serverUrl + '/remote/device/apps'));
  const second = await manager.connect(selected);
  assert.notEqual(first.fingerprint256, second.fingerprint256);
  await manager.close();
  await assert.rejects(manager.connect(selected), /remote_control_closed/);
  assert.deepEqual(await fs.readdir(dir), []);
});

test('LAN startup failure or cancellation never leaves a bridge, an app listener or a temporary mirror', async t => {
  const {manager, dir} = await fixture(t);
  await assert.rejects(manager.connect({...selected, sessionIds:['missing']}), /invalid_shared_sessions/);
  const pending = manager.connect(selected);
  const cancelled = manager.disconnect();
  await assert.rejects(pending, /remote_operation_superseded/);
  await cancelled;
  assert.equal(manager.status().online, false);
  const occupied = http.createServer();
  await listen(occupied);
  t.after(() => close(occupied));
  await assert.rejects(manager.connect({...selected, port:occupied.address().port}), /lan_address_unavailable/);
  assert.deepEqual(await fs.readdir(dir), []);
  const mismatch = await fixture(t, {tls:temporaryTls('192.168.1.5')});
  await assert.rejects(mismatch.manager.connect(selected), /invalid_lan_tls/);
  assert.equal(mismatch.bridges.length, 0);
});

test('desktop LAN controls require local auth and the exact write Origin, independently of cloud controls', async t => {
  const {createAppServer} = require('../../app/lib/http');
  const {dir} = await fixture(t);
  const tls = temporaryTls(host), authToken = 'desktop_' + 'x'.repeat(32);
  const session = {id:'shared', engine:'codex', rev:1, messages:[]};
  const relay = {
    _backendServices:true, store:{dataDir:dir}, getSession:() => session, listSessions:() => ({sessions:[session]}),
    listEngines:() => [], getSettings:() => ({}), listProjects:() => ({projects:[]}),
    listTasks:() => ({tasks:[]}), listWorkflows:() => ({workflows:[]}),
  };
  const desktop = createAppServer({relay, port:0, noModelCalls:true, authToken, remoteLanTls:tls,
    publicDir:path.resolve(__dirname, '../../v05'), remoteInsecureLocalTest:true, remotePollMs:60000});
  await listen(desktop);
  try {
    const origin = 'http://' + host + ':' + desktop.address().port;
    const request = (route, method = 'GET', data, source = origin) => fetch(origin + '/api/remote/' + route, {
      method, headers:{Origin:source, 'X-Huixin-Token':authToken, 'Content-Type':'application/json'},
      body:JSON.stringify(data),
    });
    assert.equal((await fetch(origin + '/api/remote/lan/status')).status, 401);
    assert.equal((await request('lan/connect', 'POST', selected, 'http://127.0.0.1:1')).status, 403);
    const started = await request('lan/connect', 'POST', selected);
    assert.equal(started.status, 200);
    assert.equal((await (await request('status')).json()).state, 'disconnected');
    const call = client(await started.json(), tls.cert);
    const {code} = await (await request('lan/pairing', 'POST', {})).json();
    const {body:{appToken, app}} = await call('/remote/app/pair', {body:{code}});
    const result = await call('/remote/app/sessions', {token:appToken});
    assert.deepEqual(result.body.sessions.map(s => s.id), ['shared']);
    assert.ok(!JSON.stringify(result).includes(authToken));
    const revokePath = 'lan/apps/' + app.id;
    assert.equal((await request(revokePath, 'DELETE', undefined, 'http://127.0.0.1:1')).status, 403);
    assert.equal((await request(revokePath, 'DELETE')).status, 200);
    assert.equal((await call('/remote/app/sessions', {token:appToken})).status, 401);
    assert.equal((await request('lan/disconnect', 'POST', {})).status, 200);
    await assert.rejects(call('/remote/app/overview'));
  } finally { await close(desktop); }
});
