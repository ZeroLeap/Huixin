'use strict';
// Synthetic profiles, IPC and the real HTTP router. Never import a real relay.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { spawnSync } = require('node:child_process');
const { setTimeout: wait } = require('node:timers/promises');
const { appDataDirectory, resolveDataRoot, hostRuntime } = require('../desktop/packaged-entry.cjs');
const { startHost, pipeFor, verifyIdentity, fetchHostAuth } = require('../desktop/packaged-host.cjs');
const hostFile = require.resolve('../desktop/packaged-host.cjs');

function fixture(t) {
  const parent = fs.realpathSync.native(os.tmpdir());
  const root = fs.mkdtempSync(path.join(parent, 'huixin-host-'));
  t.after(() => {
    assert.equal(path.dirname(path.resolve(root)), parent);
    assert.match(path.basename(root), /^huixin-host-[a-zA-Z0-9]+$/);
    fs.rmSync(root, { recursive: true, force: true });
  });
  const bundle = path.join(root, '彗心.app');
  const appRoot = path.join(bundle, 'Contents/Resources/app');
  fs.mkdirSync(appRoot, { recursive: true });
  return { root, bundle, appRoot, dataRoot: path.join(root, 'profile') };
}

test('Finder profiles live in Application Support and cannot write to the bundle or its aliases', async t => {
  const { root, appRoot, bundle } = fixture(t);
  assert.equal(appDataDirectory('darwin', '/Users/test', { LOCALAPPDATA: 'unused' }), '/Users/test/Library/Application Support');
  const local = path.join(root, 'Library/Application Support');
  assert.equal(appDataDirectory('win32', root, { LOCALAPPDATA: local }), local);
  fs.mkdirSync(path.join(local, 'MH/standalone/data'), { recursive: true });
  fs.writeFileSync(path.join(local, 'MH/standalone/data/state.json'), 'synthetic unrelated application');
  assert.equal(resolveDataRoot([], appRoot, local), fs.realpathSync.native(path.join(local, 'Huixin/standalone')));
  const alias = path.join(root, 'alias');
  fs.symlinkSync(bundle, alias, process.platform === 'win32' ? 'junction' : 'dir');
  for (const dir of [bundle, bundle.replace('.app', '.APP'), alias, appRoot]) {
    const dataRoot = path.join(dir, 'forbidden');
    assert.throws(() => resolveDataRoot(['--data-root=' + dataRoot], appRoot), /OUTSIDE_PACKAGE/);
    await assert.rejects(startHost({ appRoot, dataRoot, createService: assert.fail }), /OUTSIDE_PACKAGE/);
    assert.equal(fs.existsSync(dataRoot), false);
  }
});

test('Finder can find Homebrew, user CLI tools and bundled Node without executing a shell profile', () => {
  const root = '/Applications/彗心.app/Contents/Resources/app';
  const env = { PATH: '/custom:/usr/bin:.:/custom::', HOME: '/Users/test', NODE_OPTIONS: 'unused', node_path: 'unused', ELECTRON_RUN_AS_NODE: '1' };
  const mac = hostRuntime(root, 'darwin', env);
  assert.equal(mac.execPath, root + '/runtime/node');
  assert.deepEqual(Object.keys(mac.env).sort(), ['HOME', 'PATH']);
  const paths = mac.env.PATH.split(':');
  assert.deepEqual(paths.slice(0, 2), ['/custom', '/usr/bin']);
  assert.ok(paths.every(dir => dir.startsWith('/')));
  assert.equal(new Set(paths).size, paths.length);
  for (const dir of ['/opt/homebrew/bin', '/usr/local/bin', '/Users/test/.local/bin', root + '/runtime']) assert.ok(paths.includes(dir));
  const win = hostRuntime('package', 'win32', env);
  assert.equal(win.execPath, path.join('package', 'runtime/node.exe'));
  assert.deepEqual(win.env, { HOME: env.HOME, PATH: '/custom:/usr/bin:.:/custom::' });
});

// Simulate Darwin's filesystem and socket responses on any CI runner. All
// writes stay in the fixture. Binding ends the probe before creating a service.
function macProbe(state) {
  const dir = '/private/tmp/huixin-501';
  const files = {
    ...fs,
    mkdirSync(name, opts) { if (name !== dir) return fs.mkdirSync(name, opts); assert.equal(opts.mode, 0o700); },
    lstatSync(name) {
      if (name === dir) return { isDirectory: () => true, uid: 501, mode: state.mode ?? 0o700 };
      assert.equal(name, state.socket);
      return { isSocket: () => true, uid: state.owner ?? 501, dev: 1, ino: state.inode };
    },
    openSync(name, flags) {
      assert.equal(path.basename(name), 'standalone.lock');
      assert.equal(flags & 0x20, 0x20);
      if (state.locked) throw Object.assign(new Error('busy'), { code: 'EAGAIN' });
      return 71;
    },
    fstatSync() { return { uid: 501, nlink: 1, isFile: () => true }; },
    closeSync(fd) { assert.equal(fd, 71); state.released = true; },
    unlinkSync(name) { assert.equal(name, state.socket); state.reclaimed = true; },
  };
  const net = {
    createServer: () => Object.assign(new EventEmitter(), { listen() { throw new Error('reached bind'); } }),
    createConnection(name) {
      assert.equal(name, state.socket);
      const client = Object.assign(new EventEmitter(), { setTimeout() {}, destroy() {} });
      queueMicrotask(() => {
        if (state.replace) state.inode++;
        client.emit('error', Object.assign(new Error('synthetic peer'), { code: state.response }));
      });
      return client;
    },
  };
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(hostFile, 'utf8'), {
    module, process: { platform: 'darwin', getuid: () => 501 }, setTimeout,
    require: name => name === 'node:fs' ? files : name === 'node:net' ? net : require(name),
  }, { filename: hostFile });
  return module.exports;
}

test('short per-user macOS sockets reclaim only an unchanged, owned, refused endpoint under a lease', async t => {
  const { root } = fixture(t);
  const profile = fs.realpathSync.native(root);
  const probe = macProbe({});
  const longPath = probe.pipeFor('/Users/' + '名'.repeat(150));
  assert.ok(Buffer.byteLength(longPath) <= 103);
  assert.notEqual(longPath, probe.pipeFor(profile));
  assert.throws(() => macProbe({ mode: 0o755 }).pipeFor(profile), /UNSAFE_SOCKET_DIRECTORY/);
  for (const [options, expected] of [
    [{ reclaim: true }, /reached bind/], [{ owner: 502 }, /UNSAFE_INSTANCE_SOCKET/],
    [{ replace: true }, /SOCKET_CHANGED/], [{ response: 'ETIMEDOUT' }, /synthetic peer/],
    [{ locked: true }, /synthetic peer/],
  ]) {
    const state = { inode: 15, response: 'ECONNREFUSED', socket: probe.pipeFor(profile), ...options };
    await assert.rejects(macProbe(state).startHost({ dataRoot: profile, createService: assert.fail, timeoutMs: 0 }), expected);
    assert.equal(Boolean(state.reclaimed), Boolean(options.reclaim));
    assert.equal(Boolean(state.released), !options.locked);
  }
});

test('real macOS kernel releases the lease after abrupt process exit', { skip: process.platform !== 'darwin' }, async t => {
  const { root } = fixture(t);
  const dataRoot = fs.realpathSync.native(root);
  const child = spawnSync(process.execPath, ['-e', `
    const { startHost } = require(${JSON.stringify(hostFile)});
    startHost({ dataRoot: process.argv[1], createService: () => ({ server: require('node:http').createServer() }) })
      .then(() => process.exit(19));
  `, dataRoot], { timeout: 5000 });
  assert.equal(child.status, 19);
  const host = await startHost({ dataRoot, createService: () => ({ server: http.createServer() }) });
  try {
    assert.equal(host.reused, false);
    assert.ok(fs.statSync(pipeFor(dataRoot)).isSocket());
    await verifyIdentity(host.identity);
  } finally { await host.close(); }
});

function serviceFixture(t) {
  const { appRoot, dataRoot } = fixture(t);
  const lib = path.join(appRoot, 'backend/app/lib');
  fs.mkdirSync(lib, { recursive: true });
  fs.writeFileSync(path.join(lib, 'http.js'), 'module.exports = require(' + JSON.stringify(require.resolve('../app/lib/http.js')) + ');');
  fs.writeFileSync(path.join(lib, 'relay.js'), `
    exports.createRelay = () => exports.relay = {
      _backendServices: {}, store: { state: { tasks: {} } }, activatePersistence() {}, patchSettings() {},
      runningTasks() { return []; }, cliUpdateSummary() { return { runningCount: this.updating || 0 }; },
      async close(opts) { this.closed = opts; },
    };
  `);
  return { appRoot, dataRoot, lib };
}

test('packaged HTTP shutdown refuses force, cross-origin, queued and active work, and flushes 202 before idle exit', async t => {
  const { appRoot, dataRoot, lib } = serviceFixture(t);
  const instance = await startHost({ appRoot, dataRoot });
  const { relay } = require(path.join(lib, 'relay.js'));
  const origin = 'http://127.0.0.1:' + instance.identity.port;
  assert.match(instance.authToken || '', /^[a-f0-9]{64}$/);
  const authHeaders = { 'X-Huixin-Token': instance.authToken };
  const post = (force = false, from = origin, action = 'shutdown') => fetch(origin + '/api/app/' + action, {
    method: 'POST', headers: { Origin: from, 'Content-Type': 'application/json', ...authHeaders }, body: JSON.stringify({ force }),
  });
  try {
    assert.equal((await fetch(origin + '/api/health')).status, 401);
    const bootAuth = await fetchHostAuth(instance.identity);
    assert.equal(bootAuth.authToken, instance.authToken);
    assert.match(bootAuth.bootstrapPath || '', /^\/_mh\/auth-bootstrap\?code=[a-f0-9]{64}$/);
    const health = await (await fetch(origin + '/api/health', { headers: authHeaders })).json();
    assert.equal(health.appUpdate.canShutdown, true);
    assert.equal(health.appUpdate.canForceShutdown, false);
    assert.equal((await (await fetch(origin + '/api/app/update-status', { headers: authHeaders })).json()).canRestart, false);
    assert.equal((await post(false, origin, 'restart')).status, 501);
    assert.equal((await post(false, 'http://localhost:1234')).status, 403);
    assert.equal((await post(true)).status, 409);
    relay.updating = 1;
    assert.equal((await post()).status, 409);
    relay.updating = 0;
    for (const status of ['queued', 'starting', 'running', 'stopping']) {
      relay.store.state.tasks = { synthetic: { id: 'synthetic', status } };
      const response = await post();
      assert.equal(response.status, 409);
      assert.equal((await response.json()).error, 'tasks_running');
    }
    assert.ok(!relay.appExitScheduled && !relay.closed);
    await verifyIdentity(instance.identity);
    relay.store.state.tasks = {};
    // A task accepted just before the admission gate closed must still win.
    relay.declineTaskRestart = () => { relay.store.state.tasks.late = { status: 'queued' }; };
    assert.equal((await post()).status, 202);
    for (let n = 0; n < 100 && relay.appExitScheduled; n++) await wait(10);
    assert.equal(relay.appExitScheduled, false);
    assert.ok(!relay.closed);
    await verifyIdentity(instance.identity);
    delete relay.declineTaskRestart;
    relay.store.state.tasks = {};
    const response = await post();
    assert.equal(response.status, 202);
    assert.deepEqual(await response.json(), { ok: true, shuttingDown: true });
    const record = path.join(dataRoot, 'standalone-instance.json');
    for (let n = 0; n < 100 && fs.existsSync(record); n++) await wait(10);
    assert.deepEqual(relay.closed, { discardWrites: false, resumeAfterRestart: false });
    assert.equal(fs.existsSync(record), false);
    await assert.rejects(verifyIdentity(instance.identity));
  } finally { await instance.close(); }
});

test('an idle packaged child exits naturally after acknowledging shutdown', t => {
  const { appRoot, dataRoot } = serviceFixture(t);
  const child = spawnSync(process.execPath, ['-e', `
    const { startHost } = require(${JSON.stringify(hostFile)});
    startHost({ appRoot: process.argv[1], dataRoot: process.argv[2] }).then(async host => {
      const origin = 'http://127.0.0.1:' + host.identity.port;
      const response = await fetch(origin + '/api/app/shutdown', {
        method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json', 'X-Huixin-Token': host.authToken }, body: '{}',
      });
      if (response.status !== 202 || !(await response.json()).shuttingDown) throw Error('shutdown rejected');
      process.stdout.write('accepted');
    });
  `, appRoot, dataRoot], { timeout: 8000, windowsHide: true, encoding: 'utf8' });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout, 'accepted');
  assert.equal(fs.existsSync(path.join(dataRoot, 'standalone-instance.json')), false);
});
