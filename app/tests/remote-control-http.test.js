'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createRelay } = require('../lib/relay');
const { createAppServer } = require('../lib/http');

test('desktop pairing routes require exact browser origin and never echo credentials', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-remote-http-'));
  const relay = createRelay({ dataDir: dir, noModelCalls: true, skillRoots: [], mcpSources: [], schedules: { timer: false },
    harnessScanner: { peek: () => [], scanHarnessesAsync: async () => [], status: () => ({ scanning: false }), subscribe: () => () => {}, async close() {} } });
  let bridgeStarts = 0;
  const server = createAppServer({ relay, publicDir: dir, port: 0, remoteBridgeFactory() { bridgeStarts++; throw new Error('Unexpected bridge creation'); } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await server.closeRemoteControl(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await relay.close();
    assert.equal(path.dirname(path.resolve(dir)), path.resolve(os.tmpdir())); assert.ok(path.basename(dir).startsWith('mh-remote-http-'));
    fs.rmSync(dir, { recursive: true });
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const call = (route, body, headers = {}) => fetch(origin + '/api/remote/' + route, { method: body === undefined ? 'GET' : 'POST',
    headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  const initial = await call('status'); assert.equal(initial.status, 200); assert.equal((await initial.json()).state, 'disconnected');
  for (const action of ['connect', 'disconnect', 'pairing']) {
    assert.equal((await call(action, {})).status, 403);
    assert.equal((await call(action, {}, { Origin: 'http://127.0.0.1:1' })).status, 403);
    assert.equal((await call(action, {}, { Origin: 'https://foreign.invalid' })).status, 403);
  }
  const secret = 'synthetic-secret-not-to-echo';
  const invalid = await call('connect', { serverUrl: `https://${secret}:password@example.invalid`, deviceToken: secret, sessionIds: ['s'] }, { Origin: origin });
  assert.equal(invalid.status, 400); assert.ok(!(await invalid.text()).includes(secret));
  const wrongType = await fetch(origin + '/api/remote/connect', { method: 'POST', headers: { Origin: origin, 'content-type': 'text/plain' }, body: '{}' });
  assert.equal(wrongType.status, 415);
  assert.equal((await call('unknown', {}, { Origin: origin })).status, 404);
  assert.equal((await call('pairing', {}, { Origin: origin })).status, 409);
  assert.equal((await call('disconnect', {}, { Origin: origin })).status, 200);
  assert.equal(bridgeStarts, 0);
  await server.closeRemoteControl();
  assert.equal((await call('status')).status, 503);
});
