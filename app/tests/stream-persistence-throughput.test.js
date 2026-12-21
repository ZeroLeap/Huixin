'use strict';
// Real owned store + tiny staged JSON only; no Relay, discovery, auth, models,
// network or native processes. Worker acknowledgements are manually controlled.
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const child = require('node:child_process');
for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) child[name] = () => {throw Error('STREAM_TEST_NO_PROCESS');};
globalThis.fetch = () => {throw Error('STREAM_TEST_NO_NETWORK');};
const {createStore, fileOf} = require('../lib/store');
const {LOCK_NAME} = require('../lib/store-ownership');
function deferred() {let resolve, reject; const promise = new Promise((a, b) => {resolve = a; reject = b;}); return {promise, resolve, reject};}
async function until(check) {for (let n = 0; n < 100; n++) {if (check()) return; await new Promise(resolve => setImmediate(resolve));} assert.ok(check(), 'controlled worker reaches checkpoint');}
function fixture(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-stream-throughput-')), calls = [], pending = [];
  const store = createStore(root, {...options, snapshotStager({file, state, tag}) {
    assert.equal(file, fileOf(root)); assert.match(tag, /^[a-zA-Z0-9_-]+$/);
    const gate = deferred(), temporary = `${file}.tmp-${tag}`, snapshot = JSON.stringify(state) + '\n';
    const call = {gate, temporary, settled: false, ack() {
      if (call.settled) return; call.settled = true;
      const fd = fs.openSync(temporary, 'wx', 0o600);
      try {fs.writeFileSync(fd, snapshot, 'utf8'); fs.fsyncSync(fd);} finally {fs.closeSync(fd);}
      gate.resolve(temporary);
    }, fail(error) {if (!call.settled) {call.settled = true; gate.reject(error);}}};
    calls.push(call); return gate.promise;
  }});
  store.state.settings.theme = 'dark'; store.save();
  t.after(async () => {
    // Stop new dirty stages before releasing held ACKs, including when a test
    // assertion failed while a later progress snapshot was still queued.
    const closing = typeof store.closeDeferred === 'function' ? Promise.resolve(store.closeDeferred()).catch(error => {
      assert.ok(['STORE_OWNERSHIP_LOST', 'STORE_DURABILITY_FAILED'].includes(error.code));
    }) : Promise.resolve();
    for (const call of calls) if (!call.settled) call.ack();
    await Promise.allSettled(pending);
    await closing;
    try {store.close();} catch (error) {assert.equal(error.code, 'STORE_OWNERSHIP_LOST');}
    assert.equal(path.dirname(fs.realpathSync(root)), fs.realpathSync(os.tmpdir())); assert.match(path.basename(root), /^mh-stream-throughput-/);
    fs.rmSync(root, {recursive: true, force: true});
  });
  return {store, root, calls, disk: () => JSON.parse(fs.readFileSync(fileOf(root), 'utf8')),
    observe(promise) {const observed = Promise.resolve(promise); observed.catch(() => {}); pending.push(observed); return observed;},
    noStageFiles() {assert.deepEqual(fs.readdirSync(root).filter(name => name.includes('.tmp-')), []);}};
}

test('a manually held streaming snapshot leaves the event loop responsive and the durable state unchanged until acknowledgement', {timeout: 5000}, async t => {
  const f = fixture(t); f.store.state.settings.theme = 'light';
  const save = f.observe(f.store.saveDeferred()); await until(() => f.calls.length === 1);
  let settled = false; save.finally(() => {settled = true;}).catch(() => {});
  let heartbeat = 0; await new Promise(resolve => setImmediate(() => {heartbeat++; resolve();}));
  assert.equal(heartbeat, 1); assert.equal(settled, false); assert.equal(f.disk().settings.theme, 'dark');
  f.calls[0].ack(); await save; await f.store.flushDeferred();
  assert.equal(f.disk().settings.theme, 'light'); f.noStageFiles();
});

test('one in-flight streaming save coalesces subsequent progress into the latest dirty snapshot', {timeout: 5000}, async t => {
  const f = fixture(t); f.store.state.settings.theme = 'first'; const one = f.observe(f.store.saveDeferred());
  await until(() => f.calls.length === 1);
  f.store.state.settings.theme = 'middle'; const two = f.observe(f.store.saveDeferred());
  f.store.state.settings.theme = 'latest'; const three = f.observe(f.store.saveDeferred());
  const flushed = f.observe(f.store.flushDeferred()); let done = false; flushed.then(() => {done = true;});
  await new Promise(resolve => setImmediate(resolve)); assert.equal(f.calls.length, 1); assert.equal(done, false);
  f.calls[0].ack(); await until(() => f.calls.length === 2); assert.equal(done, false);
  f.calls[1].ack(); await Promise.all([one, two, three, flushed]);
  assert.equal(f.calls.length, 2); assert.equal(f.disk().settings.theme, 'latest'); f.noStageFiles();
});

test('a later synchronous control save fences an older worker acknowledgement and its dirty follow-up', {timeout: 5000}, async t => {
  const f = fixture(t); f.store.state.settings.theme = 'old-stream'; const old = f.observe(f.store.saveDeferred());
  await until(() => f.calls.length === 1);
  f.store.state.settings.theme = 'queued-stream'; const dirty = f.observe(f.store.saveDeferred());
  f.store.state.settings.theme = 'new-control'; f.store.save(); assert.equal(f.disk().settings.theme, 'new-control');
  f.calls[0].ack(); await Promise.all([old, dirty]); await f.store.flushDeferred();
  assert.equal(f.calls.length, 1, 'control save retires dirty snapshots from its previous epoch');
  assert.equal(f.disk().settings.theme, 'new-control'); f.noStageFiles();
});

test('close awaits held worker cleanup after the final synchronous save and rejects later streaming work', {timeout: 5000}, async t => {
  const f = fixture(t); f.store.state.settings.theme = 'old-stream'; const old = f.observe(f.store.saveDeferred());
  await until(() => f.calls.length === 1); f.store.state.settings.theme = 'final-control'; f.store.save();
  let closed = false; const closing = f.observe(f.store.closeDeferred()).then(() => {closed = true;});
  await new Promise(resolve => setImmediate(resolve)); assert.equal(closed, false);
  f.calls[0].ack(); await Promise.all([old, closing]); f.store.close();
  assert.equal(closed, true); assert.equal(f.disk().settings.theme, 'final-control'); f.noStageFiles();
  await assert.rejects(async () => f.store.saveDeferred(), error => ['STORE_CLOSED', 'STORE_WRITES_DISCARDED'].includes(error.code));
});

test('worker stage failure marks persistence unhealthy, keeps the old durable snapshot, and requires explicit successful retry', {timeout: 5000}, async t => {
  const f = fixture(t); f.store.state.settings.theme = 'unsaved'; const saving = f.observe(f.store.saveDeferred());
  await until(() => f.calls.length === 1);
  f.calls[0].fail(Object.assign(Error('SYNTHETIC_PRIVATE_STAGE_PATH'), {code: 'ENOSPC'}));
  await assert.rejects(saving, error => error.code === 'STORE_DURABILITY_FAILED');
  assert.equal(f.store.persistenceHealth().status, 'failed'); assert.equal(f.store.persistenceHealth().writable, false);
  assert.doesNotMatch(JSON.stringify(f.store.persistenceHealth()), /SYNTHETIC_PRIVATE_STAGE_PATH/);
  assert.equal(f.disk().settings.theme, 'dark');
  await assert.rejects(async () => f.store.saveDeferred(), error => error.code === 'STORE_DURABILITY_FAILED');
  assert.equal(f.calls.length, 1, 'failure cannot silently dispatch another stage');
  f.store.retrySave(); assert.equal(f.store.persistenceHealth().status, 'healthy'); assert.equal(f.disk().settings.theme, 'unsaved'); f.noStageFiles();
});

test('a late successful stream stage cannot clear a newer synchronous control write failure or replace its durable predecessor', {timeout: 5000}, async t => {
  let failControl = false;
  const io = {...fs, writeFileSync(...args) {if (failControl) throw Object.assign(Error('SYNTHETIC_CONTROL_ENOSPC'), {code: 'ENOSPC'}); return fs.writeFileSync(...args);}};
  const f = fixture(t, {persistenceFs: io}); f.store.state.settings.theme = 'old-stream';
  const saving = f.observe(f.store.saveDeferred()); await until(() => f.calls.length === 1);
  f.store.state.settings.theme = 'failed-control'; failControl = true;
  assert.throws(() => f.store.save(), error => error.code === 'STORE_DURABILITY_FAILED'); failControl = false;
  f.calls[0].ack(); await saving; await f.store.flushDeferred();
  assert.equal(f.store.persistenceHealth().status, 'failed'); assert.equal(f.store.persistenceHealth().writable, false);
  assert.equal(f.disk().settings.theme, 'dark'); f.noStageFiles();
  assert.throws(() => f.store.save(), error => error.code === 'STORE_DURABILITY_FAILED');
  f.store.retrySave(); assert.equal(f.disk().settings.theme, 'failed-control');
});

test('a superseded stream failure cannot poison a newer successfully persisted control snapshot while ownership is still valid', {timeout: 5000}, async t => {
  const f = fixture(t); f.store.state.settings.theme = 'old-stream'; const saving = f.observe(f.store.saveDeferred());
  await until(() => f.calls.length === 1);
  f.store.state.settings.theme = 'new-control'; f.store.save(); assert.equal(f.disk().settings.theme, 'new-control');
  f.calls[0].fail(Object.assign(Error('SYNTHETIC_SUPERSEDED_STAGE_FAILURE'), {code: 'ENOSPC'}));
  await saving; await f.store.flushDeferred();
  assert.equal(f.store.persistenceHealth().status, 'healthy'); assert.equal(f.store.persistenceHealth().writable, true);
  assert.equal(f.disk().settings.theme, 'new-control'); f.store.assertWritable(); f.noStageFiles();
});

test('ownership replacement before worker acknowledgement prevents publication and preserves replacement lock metadata', {timeout: 5000}, async t => {
  const f = fixture(t); f.store.state.settings.theme = 'stale-owner'; const saving = f.observe(f.store.saveDeferred());
  await until(() => f.calls.length === 1);
  const lock = path.join(f.root, LOCK_NAME), replacement = JSON.parse(fs.readFileSync(lock, 'utf8')); replacement.token = 'f'.repeat(64);
  fs.writeFileSync(lock, JSON.stringify(replacement)); f.calls[0].ack();
  await assert.rejects(saving, error => error.code === 'STORE_OWNERSHIP_LOST');
  assert.equal(f.store.persistenceHealth().writable, false); assert.equal(f.disk().settings.theme, 'dark'); f.noStageFiles();
  assert.throws(() => f.store.close(), error => error.code === 'STORE_OWNERSHIP_LOST');
  assert.equal(JSON.parse(fs.readFileSync(lock, 'utf8')).token, replacement.token);
});

test('discarding writes while a stage is pending prevents a late acknowledgement from publishing abandoned state', {timeout: 5000}, async t => {
  const f = fixture(t); f.store.state.settings.theme = 'abandoned'; const saving = f.observe(f.store.saveDeferred());
  await until(() => f.calls.length === 1); f.store.discardPendingWrites(); f.calls[0].ack();
  await saving; await f.store.flushDeferred(); assert.equal(f.disk().settings.theme, 'dark'); f.noStageFiles();
  assert.equal(f.store.persistenceHealth().status, 'discarded');
});

test('the default real worker stages a tiny snapshot without parent-thread write or fsync and publishes it with no temporary files', {timeout: 5000}, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-stream-real-worker-'));
  const store = createStore(root);
  t.after(async () => {
    await store.closeDeferred(); store.close();
    assert.equal(path.dirname(fs.realpathSync(root)), fs.realpathSync(os.tmpdir()));
    assert.match(path.basename(root), /^mh-stream-real-worker-/); fs.rmSync(root, {recursive: true, force: true});
  });
  store.state.settings.theme = 'dark'; store.save();
  store.state.settings.theme = 'light';
  const originalWrite = fs.writeFileSync, originalFsync = fs.fsyncSync;
  let parentWrites = 0, parentFsyncs = 0, heartbeat = 0;
  try {
    // Separate worker isolates have their own fs exports. This controlled
    // parent-only poison proves staging does not fall back to synchronous I/O
    // here, without asserting a machine-dependent worker completion deadline.
    fs.writeFileSync = () => {parentWrites++; throw Error('PARENT_THREAD_STAGE_WRITE');};
    fs.fsyncSync = () => {parentFsyncs++; throw Error('PARENT_THREAD_STAGE_FSYNC');};
    const saving = store.saveDeferred();
    const observed = saving.catch(error => {throw error;}); observed.catch(() => {});
    await new Promise(resolve => setImmediate(() => {heartbeat++; resolve();}));
    const receipt = await observed; await store.flushDeferred();
    assert.equal(receipt.persisted, true);
  } finally {fs.writeFileSync = originalWrite; fs.fsyncSync = originalFsync;}
  assert.equal(heartbeat, 1); assert.equal(parentWrites, 0); assert.equal(parentFsyncs, 0);
  assert.equal(JSON.parse(fs.readFileSync(fileOf(root), 'utf8')).settings.theme, 'light');
  assert.equal(store.persistenceHealth().status, 'healthy');
  assert.deepEqual(fs.readdirSync(root).filter(name => name.includes('.tmp-')), []);
});
