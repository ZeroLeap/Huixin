'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const vm = require('node:vm');
const stage = path.resolve(__dirname, '../../app/lib');
const {createRemoteControl} = require(path.join(stage, 'remote-control.js'));
const token = 'fixture_device_' + 'D'.repeat(48);
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const close = server => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); });
async function httpFactory() {
  const httpFile = path.join(stage, 'http.js');
  const moduleObject = {exports: {}};
  vm.runInNewContext(await fs.readFile(httpFile, 'utf8'), {module: moduleObject, exports: moduleObject.exports,
    require(name) {
      if (name === './backend-services') return {attachBackendServices() { throw Error('fixture_must_not_initialize_services'); }};
      if (name === './remote-control') return require(path.join(stage, 'remote-control.js'));
      if (name.startsWith('.')) return require(path.resolve(stage, name));
      return require(name);
    }, Buffer, URL, setTimeout, clearTimeout}, {filename: httpFile});
  return moduleObject.exports.createAppServer;
}

async function fixture(t, extra = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mh-manager-v2-'));
  const requests = [];
  const remote = http.createServer(async (req, res) => {
    let text = '';
    for await (const piece of req) text += piece;
    requests.push({method: req.method, url: req.url, authorization: req.headers.authorization, text});
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(req.url === '/remote/device/apps' ? {apps: [{id: 'a_fixture', name: 'Fixture phone'}]} : {revoked: true}));
  });
  await listen(remote);
  const origin = `http://127.0.0.1:${remote.address().port}`;
  const bridges = [];
  const options = {dataDir: path.join(dir, 'desktop'), localUrl: () => origin, insecureLocalTest: true,
    pollMs: 100000, getSession: id => { if (id !== 's_fixture') throw Error('missing'); return {}; },
    createBridge(config) {
      const entry = {config, count: 0, truncated: false, stopped: false};
      bridges.push(entry);
      return {async tick() { entry.count = config.shareMode === 'all' ? 200 : config.sessionIds.length; entry.truncated = config.shareMode === 'all'; },
        stats: () => ({sharedCount: entry.count, truncated: entry.truncated}), async stop() { entry.stopped = true; }};
    }, ...extra};
  const manager = createRemoteControl(options);
  t.after(async () => {
    await manager.close();
    await close(remote);
    assert.equal(path.dirname(path.resolve(dir)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(dir).startsWith('mh-manager-v2-'));
    await fs.rm(dir, {recursive: true, force: true});
  });
  return {manager, options, dir, origin, requests, bridges,
    config: {serverUrl: origin, deviceToken: token, sessionIds: ['s_fixture']}};
}

test('manager preserves selected storage and migrates old config; all persists without credentials or auto-connect', async t => {
  const f = await fixture(t);
  assert.equal(f.manager.status().shareMode, 'selected');
  assert.equal(f.manager.status().sharedCount, 0);
  const selected = await f.manager.connect(f.config);
  assert.equal(selected.shareMode, 'selected');
  assert.equal(selected.sharedCount, 1);
  assert.equal(selected.truncated, false);
  assert.equal(Object.hasOwn(f.bridges[0].config, 'shareMode'), false);
  const savedFile = path.join(f.options.dataDir, 'connection.json');
  assert.deepEqual(JSON.parse(await fs.readFile(savedFile, 'utf8')), {serverUrl: f.origin, sessionIds: ['s_fixture']});
  await f.manager.disconnect();
  const restored = createRemoteControl({...f.options, createBridge() { throw Error('must_not_start'); }});
  assert.equal(restored.status().shareMode, 'selected');
  assert.equal(restored.status().credentialRequired, true);
  await restored.close();
  const all = await f.manager.connect({serverUrl: f.origin, deviceToken: token, shareMode: 'all'});
  assert.equal(all.shareMode, 'all');
  assert.equal(all.sharedCount, 200);
  assert.equal(all.truncated, true);
  assert.equal(f.bridges[1].config.shareMode, 'all');
  assert.deepEqual(f.bridges[1].config.sessionIds, []);
  const savedText = await fs.readFile(savedFile, 'utf8');
  assert.deepEqual(JSON.parse(savedText), {serverUrl: f.origin, sessionIds: [], shareMode: 'all'});
  assert.ok(!savedText.includes(token));
  await f.manager.disconnect();
  const restoredAll = createRemoteControl({...f.options, createBridge() { throw Error('must_not_start'); }});
  assert.equal(restoredAll.status().shareMode, 'all');
  assert.equal(restoredAll.status().sharedCount, 0);
  assert.equal(restoredAll.status().truncated, false);
  assert.equal(restoredAll.status().online, false);
  await restoredAll.close();
});

test('manager validates mode and selected sessions before creating any bridge', async t => {
  const f = await fixture(t);
  await assert.rejects(f.manager.connect({...f.config, shareMode: 'ALL'}), /invalid_share_mode/);
  await assert.rejects(f.manager.connect({...f.config, sessionIds: []}), /invalid_shared_sessions/);
  await assert.rejects(f.manager.connect({...f.config, sessionIds: ['missing']}), /invalid_shared_sessions/);
  await assert.rejects(f.manager.connect({...f.config, shareMode: 'all', unexpected: true}), /invalid_remote_connection/);
  assert.equal(f.bridges.length, 0);
  const connected = await f.manager.connect({...f.config, shareMode: 'all', sessionIds: ['missing']});
  assert.equal(connected.shareMode, 'all');
});

test('manager forwards App list/revocation using only the active device credential and rejects disconnected calls', async t => {
  const f = await fixture(t);
  await assert.rejects(f.manager.apps(), /remote_not_connected/);
  await f.manager.connect(f.config);
  assert.deepEqual(await f.manager.apps(), {apps: [{id: 'a_fixture', name: 'Fixture phone'}]});
  assert.deepEqual(await f.manager.revokeApp('a_fixture'), {revoked: true});
  await assert.rejects(f.manager.revokeApp('../escape'), /invalid_app_id/);
  assert.deepEqual(f.requests.map(r => [r.method, r.url]), [['GET', '/remote/device/apps'], ['DELETE', '/remote/device/apps/a_fixture']]);
  assert.ok(f.requests.every(r => r.authorization === `Bearer ${token}` && r.text === ''));
  await f.manager.disconnect();
  await assert.rejects(f.manager.revokeApp('a_fixture'), /remote_not_connected/);
  assert.equal(f.bridges[0].stopped, true);
});

test('actual desktop HTTP routes keep loopback Origin guards for App revocation', async t => {
  const f = await fixture(t);
  // Execute the staged HTTP module unchanged. Backend services are deliberately
  // unreachable: this fixture injects an already initialized synthetic relay.
  const relay = {_backendServices: true, store: {dataDir: path.join(f.dir, 'http-desktop')}, getSession: () => ({})};
  const local = (await httpFactory())({relay, port: 0, remoteBridgeFactory: f.options.createBridge,
    remoteInsecureLocalTest: true, remotePollMs: 100000});
  await listen(local);
  t.after(() => close(local));
  const origin = `http://127.0.0.1:${local.address().port}`;
  async function request(route, method = 'GET', body, headers = {}) {
    const response = await fetch(origin + route, {method, headers: {'Content-Type': 'application/json', ...headers},
      ...(body === undefined ? {} : {body: JSON.stringify(body)})});
    const text = await response.text();
    return {status: response.status, data: response.headers.get('content-type')?.includes('application/json') ? JSON.parse(text) : text};
  }
  assert.equal((await request('/api/remote/apps')).status, 409);
  assert.equal((await request('/api/remote/connect', 'POST', f.config, {Origin: origin})).status, 200);
  assert.equal((await request('/api/remote/status')).data.shareMode, 'selected');
  assert.deepEqual((await request('/api/remote/apps')).data, {apps: [{id: 'a_fixture', name: 'Fixture phone'}]});
  assert.equal((await request('/api/remote/apps', 'GET', undefined, {Origin: 'https://evil.invalid'})).status, 403);
  assert.equal((await request('/api/remote/apps/a_fixture', 'DELETE')).status, 403);
  assert.equal((await request('/api/remote/apps/a_fixture', 'DELETE', undefined, {Origin: 'http://localhost:1'})).status, 403);
  assert.equal((await request('/api/remote/apps/a_fixture', 'DELETE', undefined, {Origin: origin})).status, 200);
  assert.equal((await request('/api/remote/apps/%2e%2e%2fescape', 'DELETE', undefined, {Origin: origin})).status, 404);
  assert.equal((await request('/api/remote/apps/a_fixture', 'POST', {}, {Origin: origin})).status, 404);
  const deletes = f.requests.filter(r => r.method === 'DELETE');
  assert.equal(deletes.length, 1);
  assert.equal(deletes[0].url, '/remote/device/apps/a_fixture');
});

test('remote summary discovers large histories without transmitting raw history and preserves generation/pending counts', async t => {
  const {projectSession} = require('../lib/protocol.cjs');
  const {projectIndex} = require('../lib/protocol-v2.cjs');
  const history = 'PRIVATE_HISTORY_' + 'x'.repeat(16000);
  const session = {id: 's_large', title: 'Large session', engine: 'codex', model: 'm1', nativeIds: {codex: 'PRIVATE_NATIVE_ID'},
    project: 'D:\\fixture', parentSessionId: 's_parent', workflowId: 'w_fixture', archived: false, pinned: true, rev: 32,
    lastActivityAt: '2026-10-24T01:00:00Z', rawEvents: ['PRIVATE_RAW_EVENT'],
    messages: Array.from({length: 500}, (_, i) => ({id: 'm_' + i, role: i % 2 ? 'agent' : 'user', text: history,
      execution: {thoughts: 'PRIVATE_EXECUTION'}, approvals: [{id: 'ap_' + i, status: i === 0 ? 'pending' : 'completed'}]}))};
  session.messages.push({id: 'm_last', role: 'agent', text: '**Ready** [link](https://example.invalid)', status: 'completed',
    userInputs: [{id: 'in', status: 'pending'}], interactionRequests: [{id: 'form', status: 'pending', content: 'PRIVATE_FORM'}]});
  const archived = {...session, id: 's_archived', archived: true};
  let includeChildren;
  const relay = {_backendServices: true, listSessions(params) { includeChildren = params.get('includeChildren'); return {sessions: [session, archived]}; }};
  const local = (await httpFactory())({relay, port: 0});
  await listen(local);
  t.after(() => close(local));
  const origin = `http://127.0.0.1:${local.address().port}`;
  const response = await fetch(origin + '/api/sessions?summary=remote&includeChildren=true');
  assert.equal(response.status, 200);
  const text = await response.text();
  assert.ok(Buffer.byteLength(text) < 4000);
  for (const secret of ['PRIVATE_HISTORY', 'PRIVATE_EXECUTION', 'PRIVATE_RAW_EVENT', 'PRIVATE_NATIVE_ID', 'PRIVATE_FORM']) assert.ok(!text.includes(secret));
  const summary = JSON.parse(text).sessions[0];
  assert.equal(includeChildren, 'true');
  assert.equal(summary.messages.length, 1);
  assert.equal(summary.messages[0].text, 'Ready link');
  assert.deepEqual(summary.pending, {approvals: 1, inputs: 1, interactions: 1});
  assert.equal(summary.generation, projectSession(session).generation);
  assert.equal(summary.rev, session.rev);
  assert.equal(summary.parentSessionId, 's_parent');
  assert.equal(summary.workflowId, 'w_fixture');
  assert.equal(projectIndex(summary).status, 'waiting');
  assert.deepEqual(projectIndex(summary), projectIndex(session));
  assert.equal(JSON.parse(text).sessions[1].archived, true);
  const full = await fetch(origin + '/api/sessions?includeChildren=true');
  const original = (await full.json()).sessions[0];
  assert.equal(original.messages.length, 501);
  assert.equal(original.nativeIds.codex, 'PRIVATE_NATIVE_ID');
  assert.equal(original.rawEvents[0], 'PRIVATE_RAW_EVENT');
});
