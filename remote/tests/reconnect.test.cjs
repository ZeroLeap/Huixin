'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const vm = require('node:vm');
const {setTimeout: delay} = require('node:timers/promises');
const {createRemoteControl} = require('../../app/lib/remote-control');
const {createAppServer} = require('../../app/lib/http');

const deviceToken = 'mock_device_' + 'D'.repeat(48);
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve('http://127.0.0.1:' + server.address().port)));
const close = server => new Promise((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
async function eventually(predicate) {
  for (let i = 0; i < 200; i++) {
    if (await predicate()) return;
    await delay(10);
  }
  assert.fail('timed out waiting for remote state');
}

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mh-reconnect-'));
  const dataDir = path.join(root, 'remote-control');
  const file = path.join(dataDir, 'connection.json');
  const slots = new Map(), bridges = [], managers = [], servers = [];
  const keyring = {
    async writeGenericCredential({targetName, blobBase64}) {
      slots.set(targetName, blobBase64);
      return {ok: true};
    },
    async readGenericCredential(name) { return {ok: true, found: slots.has(name), blobBase64: slots.get(name)}; },
    async deleteGenericCredential(name) { return {ok: true, deleted: slots.delete(name)}; },
  };
  const remote = http.createServer(async (req, res) => {
    for await (const _ of req) {}
    if (remote.rejectDevices || req.headers.authorization !== 'Bearer ' + deviceToken || req.headers['x-huixin-token']) res.statusCode = 401;
    const result = req.url === '/remote/device/pairing'
      ? {code: 'ABCDEFGHJK', expiresAt: new Date(Date.now() + 60000).toISOString()} : {};
    res.end(JSON.stringify(result));
  });
  const origin = await listen(remote);
  const config = {serverUrl: origin, deviceToken, sessionIds: ['shared'], shareMode: 'selected', rememberDevice: true};
  const options = {
    dataDir, getSession: () => ({}), keyring, insecureLocalTest: true, localUrl: () => origin, pollMs: 100000,
    createBridge(input) {
      const bridge = {input, async tick() {}, async stop() { this.stopped = true; }};
      bridges.push(bridge);
      return bridge;
    },
  };
  function manager(overrides = {}) {
    const control = createRemoteControl({...options, ...overrides});
    managers.push(control);
    return control;
  }
  t.after(async () => {
    for (const server of servers) if (server.listening) await close(server);
    for (const control of managers) await control.close();
    await close(remote);
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(root).startsWith('mh-reconnect-'));
    await fs.rm(root, {recursive: true, force: true});
  });
  return {root, file, manager, config, options, bridges, keyring, slots, servers, remote,
    saved: async () => JSON.parse(await fs.readFile(file, 'utf8'))};
}

test('listening hook restores an opted-in desktop on its new port, explicit disconnect forgets it', async t => {
  const f = await fixture(t);
  async function desktop() {
    const authToken = 'local_test_' + f.servers.length;
    const relay = {_backendServices: true, store: {dataDir: f.root}, getSession: () => ({})};
    const server = createAppServer({relay, port: 0, authToken, remoteKeyring: f.keyring, remoteInsecureLocalTest: true,
      remoteBridgeFactory: f.options.createBridge, remotePollMs: 100000});
    f.servers.push(server);
    const origin = await listen(server);
    async function call(route, data) {
      const response = await fetch(origin + '/api/remote/' + route, {
        headers: {Origin: origin, 'Content-Type': 'application/json', 'X-Huixin-Token': authToken},
        ...(data ? {method: 'POST', body: JSON.stringify(data)} : {}),
      });
      assert.equal(response.status, 200);
      const text = await response.text();
      assert.ok(!text.includes(deviceToken) && !text.includes(authToken));
      return JSON.parse(text);
    }
    return {call, origin, authToken, server};
  }
  const first = await desktop();
  assert.equal((await first.call('connect', f.config)).online, true);
  assert.deepEqual((await first.call('pairing', {})).qr, {v: 2, url: f.config.serverUrl, code: 'ABCDEFGHJK'});
  await close(first.server);
  assert.equal(f.slots.size, 1);
  assert.deepEqual(await f.saved(), {serverUrl: f.config.serverUrl, shareMode: 'selected', sessionIds: ['shared'], rememberDevice: true});
  const second = await desktop();
  await eventually(async () => (await second.call('status')).online);
  const input = f.bridges[1].input;
  assert.equal(input.shareMode, 'selected');
  assert.equal(input.localUrl, second.origin);
  assert.ok(input.localAuthToken === second.authToken && input.deviceToken === deviceToken);
  assert.equal((await second.call('disconnect', {})).rememberDevice, false);
  assert.equal(f.slots.size, 0);
  await close(second.server);
  const third = await desktop();
  assert.equal((await third.call('status')).state, 'disconnected');
  assert.equal(f.bridges.length, 2);
});

test('a remembered credential cannot be redirected, expanded, switched to v1 or reused for another profile', async t => {
  const f = await fixture(t);
  const first = f.manager();
  await first.connect(f.config);
  await first.close();
  const saved = await f.saved();
  for (const changes of [{serverUrl: 'https://different.invalid'}, {shareMode: 'all'}, {shareMode: undefined}, {sessionIds: ['other']}]) {
    await fs.writeFile(f.file, JSON.stringify({...saved, ...changes}));
    const status = await f.manager().restore();
    assert.equal(status.lastError, 'remote_credential_invalid');
    assert.equal(status.credentialRequired, true);
  }
  await fs.writeFile(f.file, JSON.stringify(saved));
  const other = path.join(f.root, 'other');
  await fs.mkdir(other);
  await fs.copyFile(f.file, path.join(other, 'connection.json'));
  assert.equal((await f.manager({dataDir: other}).restore()).lastError, 'remote_credential_missing');
  const missing = f.manager({getSession() { throw Error('deleted'); }});
  assert.equal((await missing.restore()).lastError, 'invalid_shared_sessions');
  assert.equal(f.bridges.length, 1);
});

test('workbench needs explicit all sharing, is bound to the stored scope and exposes only known errors', async t => {
  const f = await fixture(t);
  const first = f.manager();
  await assert.rejects(first.connect({...f.config, rememberDevice: 1}), /invalid_remote_connection/);
  await assert.rejects(first.connect({...f.config, workbench: true}), /invalid_workbench_scope/);
  await first.connect({...f.config, shareMode: 'all', workbench: true});
  assert.equal(f.bridges[0].input.workbench, true);
  f.bridges[0].stats = () => ({workbenchError: 'workbench_unsupported'});
  assert.equal(first.status().workbenchError, 'workbench_unsupported');
  f.bridges[0].stats = () => ({workbenchError: deviceToken});
  assert.equal(first.status().workbenchError, undefined);
  await first.close();
  await fs.writeFile(f.file, JSON.stringify({...await f.saved(), workbench: false}));
  assert.equal((await f.manager().restore()).lastError, 'remote_credential_invalid');
});

test('failed initial sync removes staged credentials, and non-remembered replacements clear the previous slot', async t => {
  const f = await fixture(t);
  const broken = f.manager({createBridge: () => ({tick() { throw Error('remote_auth_failed'); }, async stop() {}})});
  await assert.rejects(broken.connect(f.config), /remote_auth_failed/);
  assert.equal(f.slots.size, 0);
  assert.equal((await f.saved()).rememberDevice, undefined);
  const manager = f.manager();
  await manager.connect({...f.config, shareMode: 'all'});
  await manager.connect({...f.config, rememberDevice: false});
  assert.equal(f.slots.size, 0);
  assert.equal((await f.saved()).rememberDevice, undefined);
  assert.equal(f.bridges[0].stopped, true);
});

test('failed keyring writes cannot fall back to plaintext, failed cleanup is retryable after restart', async t => {
  const f = await fixture(t);
  const remove = f.keyring.deleteGenericCredential;
  const write = f.keyring.writeGenericCredential;
  f.keyring.writeGenericCredential = async value => { await write(value); throw Error(deviceToken); };
  const manager = f.manager();
  await assert.rejects(manager.connect(f.config), /remote_credential_write_failed/);
  assert.equal(f.slots.size, 0);
  f.keyring.deleteGenericCredential = async () => ({ok: false});
  await assert.rejects(manager.connect(f.config), /remote_credential_delete_failed/);
  assert.equal(f.slots.size, 1);
  const saved = await f.saved();
  assert.equal(saved.credentialRemovalPending, true);
  assert.equal(saved.rememberDevice, undefined);
  assert.ok(!JSON.stringify([saved, manager.status()]).includes(deviceToken));
  assert.equal(f.bridges.length, 0);
  await manager.close();
  f.keyring.deleteGenericCredential = remove;
  const next = f.manager();
  assert.equal((await next.restore()).online, false);
  assert.equal((await next.disconnect()).lastError, null);
  assert.equal(f.slots.size, 0);
});

test('startup retries a temporary outage but stops on revoked credentials', async t => {
  const f = await fixture(t);
  const first = f.manager();
  await first.connect(f.config);
  await first.close();
  let ticks = 0, revoked = false;
  const restored = f.manager({pollMs: 10, createBridge: () => ({
    async tick() {
      if (++ticks === 1) throw Error('remote_unavailable');
      if (revoked) throw Error('remote_auth_failed');
    },
    async stop() {},
  })});
  assert.equal((await restored.restore()).lastError, 'remote_unavailable');
  await eventually(() => restored.status().online);
  revoked = true;
  await eventually(() => restored.status().credentialRequired);
  assert.equal(restored.status().lastError, 'remote_auth_failed');
  assert.equal((await f.saved()).rememberDevice, undefined);
  assert.equal(f.slots.size, 0);
  const finalCount = ticks;
  await delay(50);
  assert.equal(ticks, finalCount);
});

test('a 401 during pairing immediately disables automatic reconnection and releases the bridge', async t => {
  const f = await fixture(t);
  const control = f.manager();
  await control.connect(f.config);
  f.remote.rejectDevices = true;
  await assert.rejects(control.pairing(), /remote_auth_failed/);
  assert.equal(control.status().rememberDevice, false);
  assert.equal(control.status().credentialRequired, true);
  assert.equal(f.bridges[0].stopped, true);
  assert.equal(f.slots.size, 0);
});

test('unavailable reads preserve consent but do not launch, oversized writes fail before sync', async t => {
  const f = await fixture(t);
  const first = f.manager();
  await first.connect(f.config);
  await first.close();
  f.keyring.readGenericCredential = async () => { throw Error(deviceToken); };
  const control = f.manager();
  const status = await control.restore();
  assert.equal(status.lastError, 'remote_credential_read_failed');
  assert.equal(status.credentialRequired, true);
  assert.equal(status.rememberDevice, true);
  assert.equal(f.bridges.length, 1);
  await control.disconnect();
  f.keyring.writeGenericCredential = async () => ({ok: false, code: 'CRED_BLOB_TOO_LARGE'});
  await assert.rejects(control.connect(f.config), /remote_credential_too_large/);
  assert.equal((await f.saved()).credentialRemovalPending, undefined);
  assert.equal(f.bridges.length, 1);
  assert.equal(f.slots.size, 0);
});

test('disconnect while the keyring is locked cancels startup before a bridge can be created', async t => {
  const f = await fixture(t);
  const first = f.manager();
  await first.connect(f.config);
  await first.close();
  const read = f.keyring.readGenericCredential;
  const gate = Promise.withResolvers(), started = Promise.withResolvers();
  f.keyring.readGenericCredential = async name => { started.resolve(); await gate.promise; return read(name); };
  const restored = f.manager();
  const pending = restored.restore();
  await started.promise;
  const stop = restored.disconnect();
  gate.resolve();
  await Promise.all([pending, stop]);
  assert.equal(restored.status().state, 'disconnected');
  assert.equal(f.slots.size, 0);
  assert.equal(f.bridges.length, 1);
});

test('macOS credential adapter writes to stdin, verifies by reading back and omits secrets from argv', async () => {
  const calls = [];
  let blob = '';
  function execFile(file, args, _options, done) {
    calls.push([file, ...args]);
    if (args[0] === '-i') return {stdin: {on() {}, end(command) {
      const parts = command.trim().split(' ');
      assert.equal(parts[0], 'add-generic-password');
      blob = parts[parts.indexOf('-w') + 1];
      done(null, '', '');
    }}};
    if (args[0] === 'find-generic-password') return done(null, blob + '\n', '');
    if (args[0] === 'delete-generic-password') return done(null, '', '');
    assert.fail('unexpected macOS keychain command');
  }
  const modules = {'node:child_process': {execFile}, 'node:crypto': require('node:crypto')};
  for (const name of ['./macos-keychain', './remote-keyring']) {
    const source = await fs.readFile(path.resolve(__dirname, '../../app/lib', name + '.js'), 'utf8');
    const module = {exports: {}};
    vm.runInNewContext(source, {module, Buffer, TextDecoder, process: {platform: 'darwin'},
      require(id) { assert.ok(Object.hasOwn(modules, id)); return modules[id]; }});
    modules[name] = module.exports;
  }
  const store = modules['./remote-keyring'].createRemoteKeyring('/fixture/remote-control');
  const scope = {serverUrl: 'https://fixture.invalid', shareMode: 'all', sessionIds: [], v2: true};
  await store.write(scope, deviceToken);
  assert.deepEqual(calls[0], ['/usr/bin/security', '-i']);
  assert.equal(calls[1][1], 'find-generic-password');
  assert.ok(await store.read(scope) === deviceToken);
  await store.remove();
  assert.equal(calls.at(-1)[1], 'delete-generic-password');
  assert.ok(blob && !JSON.stringify(calls).includes(deviceToken) && !JSON.stringify(calls).includes(blob));
});
