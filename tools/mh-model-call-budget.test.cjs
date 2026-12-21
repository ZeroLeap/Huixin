'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { installModelCallBudget } = require('./mh-model-call-budget.cjs');

async function fixture(t, handler = (_req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}'); }) {
  let requests = 0;
  const server = http.createServer((req, res) => { requests++; handler(req, res); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  assert.notEqual(server.address().port, 8787);
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  let budget;
  t.after(async () => { budget?.restore(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  return { baseUrl, count: () => requests, install(extra = {}) { return budget = installModelCallBudget({ baseUrl, api: 'openai-completions', model: 'selected', limit: 2, ...extra }); } };
}
const post = (url, extra = {}) => fetch(url, { method: 'POST', body: JSON.stringify({ model: 'selected' }), ...extra });

test('counts each actual inference HTTP request, leaves catalog and MH API outside budget', async t => {
  const f = await fixture(t), b = f.install();
  await fetch(f.baseUrl + '/models'); await post(f.baseUrl + '/api/tasks');
  assert.equal(b.snapshot().attemptedRequests, 0);
  await post(f.baseUrl + '/chat/completions'); await post(f.baseUrl + '/chat/completions');
  await assert.rejects(post(f.baseUrl + '/chat/completions'), { code: 'MODEL_BUDGET_LIMIT_REACHED' });
  assert.equal(f.count(), 4); assert.equal(b.snapshot().attemptedRequests, 2);
  assert.equal(b.snapshot().successfulHeaders, 2);
});
test('same-source wrong model/protocol/query never reaches network and does not silently switch', async t => {
  const f = await fixture(t), b = f.install();
  await assert.rejects(post(f.baseUrl + '/chat/completions', { body: '{"model":"other"}' }), { code: 'MODEL_BUDGET_MODEL_MISMATCH' });
  for (const suffix of ['/responses', '/messages', '/chat/completions?alternate=1']) await assert.rejects(post(f.baseUrl + suffix), { code: 'MODEL_BUDGET_PROTOCOL_MISMATCH' });
  assert.equal(f.count(), 0); assert.equal(b.snapshot().blockedRequests, 4);
  await post(f.baseUrl + '/chat/completions'); assert.equal(f.count(), 1);
});
test('HTTP failure stops subsequent attempts while returning the actual failed HTTP response', async t => {
  const f = await fixture(t, (_req, res) => { res.writeHead(401); res.end('synthetic-private-body'); });
  const b = f.install();
  assert.equal((await post(f.baseUrl + '/chat/completions')).status, 401);
  await assert.rejects(post(f.baseUrl + '/chat/completions'), { code: 'MODEL_BUDGET_STOPPED' });
  assert.equal(f.count(), 1); assert.equal(b.snapshot().stoppedReason, 'MODEL_HTTP_FAILURE');
  assert.equal(JSON.stringify(b.snapshot()).includes('synthetic-private-body'), false);
});
test('transport failure stops subsequent requests and emits only a safe code', async t => {
  const f = await fixture(t, req => req.socket.destroy()), b = f.install();
  await assert.rejects(post(f.baseUrl + '/chat/completions'), { code: 'MODEL_BUDGET_TRANSPORT_FAILED' });
  await assert.rejects(post(f.baseUrl + '/chat/completions'), { code: 'MODEL_BUDGET_STOPPED' });
  assert.equal(f.count(), 1); assert.equal(b.snapshot().stoppedReason, 'MODEL_TRANSPORT_FAILURE');
});
test('redirect cannot forward key to a second endpoint', async t => {
  let targetRequests = 0;
  const f = await fixture(t, (req, res) => {
    if (req.url === '/redirect-target') targetRequests++;
    res.writeHead(307, { location: '/redirect-target' }); res.end();
  });
  f.install();
  await assert.rejects(post(f.baseUrl + '/chat/completions', { redirect: 'follow' }), { code: 'MODEL_BUDGET_TRANSPORT_FAILED' });
  assert.equal(targetRequests, 0); assert.equal(f.count(), 1);
});
test('Request input concurrency cannot exceed the budget and restore returns original fetch', async t => {
  const original = globalThis.fetch, f = await fixture(t), b = f.install({ limit: 1 });
  const make = () => new Request(f.baseUrl + '/chat/completions', { method: 'POST', body: '{"model":"selected"}' });
  const results = await Promise.allSettled([fetch(make()), fetch(make())]);
  assert.equal(results.filter(x => x.status === 'fulfilled').length, 1);
  assert.equal(f.count(), 1); assert.equal(b.snapshot().attemptedRequests, 1);
  assert.equal(b.restore(), true); assert.equal(b.restore(), true); assert.equal(globalThis.fetch, original);
  assert.equal(b.snapshot().restored, true);
});
for (const [api, endpoint] of [['openai-responses', '/responses'], ['anthropic-messages', '/messages']]) test('configured protocol ' + api + ' uses only its explicit endpoint', async t => {
  const f = await fixture(t), b = f.install({ api });
  await post(f.baseUrl + endpoint); assert.equal(b.snapshot().attemptedRequests, 1);
  await assert.rejects(post(f.baseUrl + '/chat/completions'), { code: 'MODEL_BUDGET_PROTOCOL_MISMATCH' });
  assert.equal(f.count(), 1);
});
test('malformed JSON and missing model cannot escape accounting guard', async t => {
  const f = await fixture(t), b = f.install();
  await assert.rejects(post(f.baseUrl + '/chat/completions', { body: 'invalid' }), { code: 'MODEL_BUDGET_INVALID_BODY' });
  await assert.rejects(post(f.baseUrl + '/chat/completions', { body: '{}' }), { code: 'MODEL_BUDGET_MODEL_MISMATCH' });
  assert.equal(f.count(), 0); assert.equal(b.snapshot().attemptedRequests, 0);
});
test('2xx headers followed by a broken stream stop subsequent inference', async t => {
  const f = await fixture(t, (_req, res) => {
    res.writeHead(200); res.flushHeaders(); res.write('partial');
    setTimeout(() => res.destroy(), 20);
  }), b = f.install();
  const response = await post(f.baseUrl + '/chat/completions');
  await assert.rejects(response.text(), { code: 'MODEL_BUDGET_STREAM_FAILED' });
  await assert.rejects(post(f.baseUrl + '/chat/completions'), { code: 'MODEL_BUDGET_STOPPED' });
  assert.equal(f.count(), 1); assert.equal(b.snapshot().stoppedReason, 'MODEL_STREAM_FAILURE');
});
test('explicit cancellation before headers is counted without permanently stopping later tasks', async t => {
  let entered;
  const ready = new Promise(resolve => { entered = resolve; });
  const f = await fixture(t, (_req, res) => { entered(); if (f.count() > 1) res.end('done'); }), b = f.install();
  const controller = new AbortController();
  const pending = post(f.baseUrl + '/chat/completions', { signal: controller.signal });
  await ready; controller.abort();
  await assert.rejects(pending, { name: 'AbortError', code: 'MODEL_BUDGET_CANCELLED' });
  assert.equal(b.snapshot().cancelledRequests, 1); assert.equal(b.snapshot().stopped, false);
  assert.equal(await (await post(f.baseUrl + '/chat/completions')).text(), 'done');
  assert.equal(b.snapshot().attemptedRequests, 2);
});
test('explicit cancellation during stream is counted and a later independent task can run', async t => {
  const f = await fixture(t, (_req, res) => {
    if (f.count() > 1) return res.end('done');
    res.writeHead(200); res.flushHeaders(); res.write('partial');
  }), b = f.install();
  const controller = new AbortController();
  const response = await post(f.baseUrl + '/chat/completions', { signal: controller.signal });
  const reading = response.text(); controller.abort();
  await assert.rejects(reading, { name: 'AbortError', code: 'MODEL_BUDGET_CANCELLED' });
  assert.equal(b.snapshot().cancelledRequests, 1); assert.equal(b.snapshot().stopped, false);
  assert.equal(await (await post(f.baseUrl + '/chat/completions')).text(), 'done');
});
test('real installed Pi SDK inference reaches the HTTP budget with a synthetic local model only', async t => {
  const backend = path.resolve(__dirname, '..');
  const { PiSdkAdapter, detectPiRuntime } = require(path.join(backend, 'probes/adapters/pi-sdk'));
  const runtimePath = path.resolve(__dirname, '../runtime/pi/node_modules/@earendil-works/pi-coding-agent/dist/index.js');
  if (!detectPiRuntime(runtimePath).compatible) return t.skip('Optional real Pi SDK is unavailable');
  const f = await fixture(t, (req, res) => {
    assert.equal(req.method, 'POST'); assert.equal(req.url, '/v1/chat/completions');
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const chunk = (delta, finish_reason = null) => 'data: ' + JSON.stringify({ id: 'local-synthetic', object: 'chat.completion.chunk', created: 1,
      model: 'selected', choices: [{ index: 0, delta, finish_reason }] }) + '\n\n';
    res.end(chunk({ role: 'assistant', content: 'LOCAL_SYNTHETIC_RESPONSE' }) + chunk({}, 'stop') + 'data: [DONE]\n\n');
  });
  const b = f.install();
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mh-budget-sdk-'));
  const project = path.join(dir, 'project'); await fs.mkdir(project);
  const adapter = new PiSdkAdapter({ runtimePath, cwd: project, projectRoot: project, sessionRoot: path.join(dir, 'sessions'),
    modelSource: { id: 'local-synthetic', revision: 1, api: 'openai-completions', baseUrl: f.baseUrl,
      models: [{ id: 'selected' }], apiKey: 'SYNTHETIC_LOCAL_KEY_ONLY' } });
  t.after(async () => {
    await adapter.close();
    assert.equal(path.dirname(path.resolve(dir)), path.resolve(os.tmpdir()));
    assert.match(path.basename(dir), /^mh-budget-sdk-/);
    await fs.rm(dir, { recursive: true, force: true });
  });
  await adapter.start(); await adapter.initialize();
  const { sessionId } = await adapter.sessionNew();
  const result = await adapter.sessionPrompt({ sessionId, text: 'Synthetic loopback transport check. Reply once and do not use tools.' });
  assert.equal(result.status, 'completed'); assert.equal(result.text, 'LOCAL_SYNTHETIC_RESPONSE');
  assert.equal(f.count(), 1); assert.equal(b.snapshot().attemptedRequests, 1);
  assert.equal(b.snapshot().stopped, false);
});
