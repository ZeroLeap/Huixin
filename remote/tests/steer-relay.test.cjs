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

test('mobile steer reaches the live relay turn once and returns only the public acknowledgement', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'huixin-mobile-steer-'));
  const relay = createRelay({
    dataDir: path.join(dir, 'data'), noModelCalls: true, resolveEngines: () => [],
    modelSourceVault: createMemoryVault(), antigravityAccountVault: createMemoryVault(),
    skillRoots: [], mcpSources: [], integrationEnv: {}, libraryHome: dir, nativeHistory: {home: dir},
    schedules: {timer: false}, artifactTimer: false, projectMenu: {timer: false},
    harnessScanner: {scanHarnessesAsync: async () => [], peek: () => [], status: () => ({}),
      subscribe: () => () => {}, async close() {}},
  });
  const server = createAppServer({relay, port: 0, noModelCalls: true});
  let bridge;
  t.after(async () => {
    await bridge?.stop();
    await new Promise(resolve => server.close(resolve));
    relay.jobs.clear();
    await relay.close();
    assert.equal(path.dirname(dir), path.resolve(os.tmpdir()));
    assert.match(path.basename(dir), /^huixin-mobile-steer-/);
    await fs.rm(dir, {recursive: true, force: true});
  });
  const session = relay.createSession({engine: 'codex', project: dir});
  session.busy = true;
  session.draft = 'adjust';
  session.messages.push(
    {id: 'old', role: 'agent', engine: 'codex', status: 'completed', turnId: 'previous'},
    {id: 'live', role: 'agent', engine: 'codex', status: 'streaming', turnId: 'current', text: ''},
    {id: 'earlier-steer', role: 'user', steer: true, expectedTurnId: 'current', text: 'earlier'},
  );
  const calls = [];
  relay.jobs.set(session.id, {
    sessionId: session.id, agentMsgId: 'live', engine: 'codex', protocol: 'codex',
    nativeId: 'private-thread', turnId: 'current', consumeEvents: true,
    adapter: {canSteer: true, async turnSteer(input) { calls.push(input); return {turnId: 'current'}; }},
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const localUrl = 'http://127.0.0.1:' + server.address().port;
  // Exercise the actual session reads and POST /steer. No discovery or external requests.
  const request = globalThis.fetch;
  let generation, receipt;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url.origin === localUrl) {
      if (url.pathname.startsWith('/api/sessions')) return request(url, init);
      if (url.pathname === '/api/engines') return Response.json({engines: [{id: 'codex', canSteer: true, models: []}]});
      return Response.json({});
    }
    if (url.pathname === '/remote/device/index') generation = JSON.parse(init.body).sessions[0].generation;
    if (url.pathname === '/remote/device/commands') return Response.json({commands: [{
      id: 'command', leaseId: 'lease', expiresAt: new Date(Date.now() + 30000).toISOString(),
      clientRequestId: 'phone1', type: 'steer', sessionId: session.id, generation, text: 'adjust',
    }]});
    if (url.pathname === '/remote/device/results') receipt = JSON.parse(init.body);
    return Response.json({ok: true});
  });
  bridge = createBridge({localUrl, serverUrl: 'https://fixture.invalid', deviceToken: 'd'.repeat(48),
    shareMode: 'selected', sessionIds: [session.id], journalPath: path.join(dir, 'journal.json')});
  await bridge.tick();
  assert.equal(receipt.result.httpStatus, 200);
  assert.equal(receipt.status, 'succeeded');
  assert.equal(session.draft, 'adjust', 'a mobile steer must not consume identical desktop draft text');
  assert.deepEqual(calls, [{threadId: 'private-thread', expectedTurnId: 'current', input: [{type: 'text', text: 'adjust'}]}]);
  const accepted = session.steerDeliveries.remote_phone1;
  assert.equal(accepted.state, 'accepted');
  assert.deepEqual(receipt.result, {httpStatus: 200, delivery: {state: 'accepted', messageId: accepted.messageId}});
});
