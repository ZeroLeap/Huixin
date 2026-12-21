'use strict';
// Synthetic local HTTP/IPC only: never loads a CLI, user state or a model.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const net = require('node:net');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { startHost, pipeFor, canonicalRoot, verifyIdentity, existingHost } = require('../desktop/packaged-host.cjs');
const { localUrl, resolveDataRoot, launchHost } = require('../desktop/packaged-entry.cjs');
const { collectTree, safeFile, backendAsset } = require('./build-mh-windows.cjs');
const fixtureRoot = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'mh-package-test-'));
process.on('exit', () => fs.rmSync(fixtureRoot, { recursive: true, force: true }));
let counter = 0;
function fresh() { const root = path.join(fixtureRoot, `case-${++counter}`); fs.mkdirSync(root); return root; }
const syntheticService = () => ({ server: http.createServer((req, res) => res.end('synthetic-service')) });
const listen = server => new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
const closeServer = server => new Promise(resolve => server.close(resolve));

test('backend package includes its reasoning profiles without expanding to runtime JSON data', () => {
  assert.equal(backendAsset('pi-model-reasoning-profiles.json'), true);
  assert.equal(backendAsset('pi-context-catalog.json'), true);
  assert.equal(backendAsset('nested/pi-context-catalog.json'), false);
  for (const file of ['state.json', 'credentials.json', 'nested/pi-model-reasoning-profiles.json']) assert.equal(backendAsset(file), false);
});

test('backend package includes the Windows terminal helper at its declared path', () => {
  assert.equal(backendAsset('panel-pty.cs'), true);
  assert.equal(backendAsset('store-snapshot-worker.cjs'), true);
  assert.equal(backendAsset('nested/panel-pty.cs'), false);
  assert.equal(backendAsset('unrelated.cs'), false);
});

test('connect mode accepts only a 127.0.0.1 HTTP origin', () => {
  assert.equal(localUrl('http://127.0.0.1:8809/'), 'http://127.0.0.1:8809/');
  for (const value of ['https://127.0.0.1/', 'http://localhost:8809/', 'http://127.0.0.1.evil/', 'http://user@127.0.0.1/', 'http://127.0.0.1/a', 'http://127.0.0.1/?a=1', 'http://127.0.0.1/#hash', 'file:///tmp/index.html', 'http://2130706433/', 'http://127.1/', 'http://127.0.0.1:0/']) assert.throws(() => localUrl(value), /MH_LOOPBACK_ORIGIN_REQUIRED/);
});
test('data remains external, and code-directory refusal does not create the rejected directory', () => {
  const root = fresh(), packageRoot = path.join(root, 'package'), appRoot = path.join(packageRoot, 'resources/app');
  fs.mkdirSync(appRoot, { recursive: true });
  const invalid = path.join(packageRoot, 'userdata');
  assert.throws(() => resolveDataRoot([`--data-root=${invalid}`], appRoot), /OUTSIDE_PACKAGE/);
  assert.equal(fs.existsSync(invalid), false);
  assert.equal(resolveDataRoot([`--data-root=${path.join(root, 'data')}`], appRoot), fs.realpathSync.native(path.join(root, 'data')));
  assert.throws(() => resolveDataRoot(['--data-root=relative'], appRoot), /ABSOLUTE_DATA_ROOT/);
});
test('eight concurrent launches acquire exactly one data writer and reuse one owner/port', async () => {
  const dataRoot = fresh(); let constructed = 0;
  const createService = async () => { constructed++; await new Promise(resolve => setTimeout(resolve, 100)); return syntheticService(); };
  const instances = await Promise.all(Array.from({ length: 8 }, () => startHost({ dataRoot, createService, timeoutMs: 5000 })));
  try {
    assert.equal(constructed, 1); assert.equal(instances.filter(item => !item.reused).length, 1);
    for (const instance of instances) assert.deepEqual(instance.identity, instances[0].identity);
    await verifyIdentity(instances[0].identity);
    for (const instance of instances.filter(item => item.reused)) await instance.close();
    await verifyIdentity(instances[0].identity); // A reused UI cannot close another backend.
  } finally { for (const instance of instances) await instance.close(); }
});
test('an occupied localhost port or forged stale record is never accepted as the backend', async () => {
  const dataRoot = fresh(); let hits = 0;
  const foreign = http.createServer((req, res) => { hits++; res.end(JSON.stringify({ ok: true })); });
  await listen(foreign);
  const forged = { port: foreign.address().port, owner: 'a'.repeat(64) };
  fs.writeFileSync(path.join(dataRoot, 'standalone-instance.json'), JSON.stringify({ application: 'mh-standalone', ...forged }));
  let instance;
  try {
    await assert.rejects(verifyIdentity(forged), /IDENTITY_MISMATCH/);
    instance = await startHost({ dataRoot, createService: syntheticService });
    assert.notEqual(instance.identity.port, forged.port); assert.notEqual(instance.identity.owner, forged.owner);
    await verifyIdentity(instance.identity); assert.equal(hits, 1);
    assert.equal(await (await fetch(`http://127.0.0.1:${forged.port}/`)).json().then(body => body.ok), true);
  } finally { await instance?.close(); await closeServer(foreign); }
});
test('a pipe with no matching persisted instance cannot redirect a launch', async () => {
  const dataRoot = canonicalRoot(fresh());
  const fakePipe = net.createServer(socket => {
    socket.on('data', chunk => {
      const request = JSON.parse(chunk.toString().trim());
      socket.end(JSON.stringify({ application: 'mh-standalone', nonce: request.nonce, owner: 'b'.repeat(64), port: 12345 }) + '\n');
    });
  });
  await new Promise((resolve, reject) => { fakePipe.once('error', reject); fakePipe.listen(pipeFor(dataRoot), resolve); });
  try { await assert.rejects(existingHost(dataRoot, 100), /RECORD_MISMATCH/); }
  finally { await closeServer(fakePipe); }
});
test('startup failure releases its own pipe so a later launch can recover', async () => {
  const dataRoot = fresh();
  await assert.rejects(startHost({ dataRoot, createService() { throw new Error('synthetic-start-failure'); } }), /synthetic-start-failure/);
  const next = await startHost({ dataRoot, createService: syntheticService });
  try { await verifyIdentity(next.identity); assert.equal(next.reused, false); }
  finally { await next.close(); }
});
test('failed runtime cleanup keeps the exclusive writer lock and can be retried', async () => {
  const dataRoot = fresh(); let attempts = 0;
  const instance = await startHost({ dataRoot, createService: () => ({ ...syntheticService(), close() {
    if (++attempts === 1) throw new Error('synthetic-cleanup-unconfirmed');
  } }) });
  try {
    await assert.rejects(instance.close(), /synthetic-cleanup-unconfirmed/);
    await verifyIdentity(instance.identity);
    const concurrent = await startHost({ dataRoot, createService: () => { throw new Error('second-writer'); } });
    assert.equal(concurrent.reused, true); assert.deepEqual(concurrent.identity, instance.identity);
    await instance.close(); assert.equal(attempts, 2);
    assert.equal(fs.existsSync(path.join(dataRoot, 'standalone-instance.json')), false);
  } finally { await instance.close(); }
});
test('an already-ready packaged secondary instance quits without creating a window', async () => {
  const entry = path.resolve(__dirname, '../desktop/main.cjs');
  let windows = 0, quits = 0;
  const app = Object.assign(new EventEmitter(), { isPackaged: true, setPath() {}, requestSingleInstanceLock: () => false,
    whenReady: () => Promise.resolve(), quit() { quits++; } });
  const native = { app, BrowserWindow: class { constructor() { windows++; } }, ipcMain: new EventEmitter(), shell: {}, nativeTheme: {} };
  vm.runInNewContext(fs.readFileSync(entry, 'utf8'), { require: name => name === 'electron' ? native : require(name),
    process: { argv: ['MH.exe', '--data-root=' + fresh()] }, __dirname: path.dirname(entry), URL, setTimeout }, { filename: entry });
  await Promise.resolve(); await Promise.resolve();
  assert.equal(quits, 1); assert.equal(windows, 0);
});
test('a detached child remains healthy after UI IPC disconnect; another launch reuses it', async () => {
  const dataRoot = fresh(), fixture = path.join(dataRoot, 'synthetic-child.cjs');
  const hostModule = path.resolve(__dirname, '../desktop/packaged-host.cjs');
  fs.writeFileSync(fixture, `const fs=require('node:fs'),http=require('node:http');const {startHost}=require(${JSON.stringify(hostModule)});(async()=>{const dataRoot=process.argv.find(a=>a.startsWith('--data-root=')).slice(12);const x=await startHost({dataRoot,createService:()=>({server:http.createServer((q,s)=>s.end('synthetic'))})});if(!x.reused)fs.writeFileSync(require('node:path').join(dataRoot,'owned-child-pid'),String(process.pid));if(process.send)process.send(x.identity);if(x.reused){process.disconnect();return;}process.on('SIGTERM',()=>x.close());})().catch(()=>process.exitCode=1);`);
  const options = { appRoot: dataRoot, dataRoot, hostPath: fixture, nodePath: process.execPath, timeoutMs: 5000 };
  let ownedPid;
  try {
    const identity = await launchHost(options);
    ownedPid = Number(fs.readFileSync(path.join(dataRoot, 'owned-child-pid'), 'utf8'));
    assert.ok(Number.isInteger(ownedPid)); assert.notEqual(ownedPid, process.pid);
    await verifyIdentity(identity);
    assert.deepEqual(await launchHost(options), identity);
    await verifyIdentity(identity);
  } finally {
    if (ownedPid) {
      // Only the exact synthetic process created above is terminated.
      process.kill(ownedPid, 'SIGTERM');
      for (let n = 0; n < 40; n++) {
        try { process.kill(ownedPid, 0); await new Promise(resolve => setTimeout(resolve, 50)); }
        catch (error) { if (error.code === 'ESRCH') break; throw error; }
      }
    }
  }
});
test('source whitelist excludes user-data/test files and rejects junction traversal', t => {
  const root = fresh();
  fs.mkdirSync(path.join(root, '.mh-local-app')); fs.writeFileSync(path.join(root, '.mh-local-app/state.json'), 'synthetic');
  fs.mkdirSync(path.join(root, 'tests')); fs.writeFileSync(path.join(root, 'tests/unit.js'), 'test');
  for (const name of ['keep.js', 'unit.test.js', '.env', 'auth.json']) fs.writeFileSync(path.join(root, name), 'synthetic');
  assert.deepEqual(collectTree(root).map(file => file.relative), ['keep.js']);
  const outside = fresh(); fs.writeFileSync(path.join(outside, 'outside.js'), 'synthetic');
  fs.symlinkSync(outside, path.join(root, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => collectTree(root), /LINK_NOT_ALLOWED/);
  assert.throws(() => safeFile(root, 'linked/outside.js'), /LINK_NOT_ALLOWED/);
});
