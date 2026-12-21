'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../v05/js/panel.js'), 'utf8');
const plain = value => JSON.parse(JSON.stringify(value));
test('a stream of unchanged browser renders cannot postpone the first viewport sync or resize a replacement page', () => {
  const f = fixture(), pending = new Map();
  let sequence = 0;
  f.env.setTimeout = callback => { pending.set(++sequence, callback); return sequence; };
  f.env.clearTimeout = id => pending.delete(id);
  const rec = f.env.browserRecord('a');
  rec.data = { generation: 'gen-a', enabled: true, url: 'http://local/', aiActive: true, aiAction: { op: 'navigate' } };
  let width = 640;
  const stage = { closest: () => ({ dataset: { browserSid: 'a' } }), getBoundingClientRect: () => ({ width, height: 720 }) };
  for (let i = 0; i < 12; i++) f.env.syncFrameViewport(stage);
  assert.equal(sequence, 1, 'identical observations must share the initial deadline');
  width = 700;
  f.env.syncFrameViewport(stage);
  assert.deepEqual([...pending.keys()], [2], 'real size changes must replace the pending request');
  rec.data = { ...rec.data, generation: 'gen-b' };
  pending.get(2)();
  assert.equal(f.calls.length, 0, 'measurement was taken before the page was replaced');
  f.env.syncFrameViewport(stage);
  pending.get(3)();
  assert.deepEqual(f.calls, [{ url: '/api/sessions/a/browser/action',
    body: { op: 'viewport', args: { mode: 'desktop', width: 700, height: 720 }, expectedGeneration: 'gen-b' } }]);
});

test('a delayed desktop status read cannot undo a confirmed Stop', async () => {
  let finish;
  const before = { generation: 'a', revision: 1, enabled: true, nativeView: true, aiActive: true };
  const stopped = { ...before, revision: 2, aiActive: false, aiStopped: true };
  const f = fixture({ get: () => new Promise(resolve => { finish = resolve; }), post: () => ({ state: stopped }) });
  f.env.window = { mhDesktop: { browserLayout() {} } };
  f.env.browserRecord('a').data = before;
  const read = f.poll();
  await f.env.browserAction('a', 'stopAI');
  finish(before);
  await read;
  assert.equal(f.env.browserRecord('a').data.aiStopped, true);
});
test('Stop remains reachable on first load and web clients without native IPC still render the page', async () => {
  const f = fixture();
  const rec = f.env.browserRecord('a');
  rec.data = { nativeView: true, enabled: true, generation: 'page-a', status: 'loading', aiActive: true, aiAction: { op: 'navigate' } };
  f.env.window = { mhDesktop: { browserLayout() {} } };
  assert.match(f.env.browserBody(), /pn-br-stop-ai/);
  rec.data.url = 'https://fixture.invalid/';
  assert.match(f.env.browserBody(), /br-native-slot/);
  f.env.window = {};
  const web = f.env.browserBody();
  assert.doesNotMatch(web, /br-native-slot/);
  assert.match(web, /br-managed-frame/);
});
test('desktop panel uses global shared persistent profile by default with optional isolation and no standalone Chrome button', async () => {
  const f = fixture();
  const rec = f.env.browserRecord('a');
  f.env.window = { mhDesktop: { browserLayout() {} } };
  rec.data = { enabled: false, status: 'closed', nativeView: true, privateMode: false, isolatedProfile: false, capabilities: {} };
  const html = f.env.browserBody();
  assert.match(html, /彗心原生浏览器/);
  assert.match(html, /全局共享持久化档案/);
  assert.doesNotMatch(html, /pn-br-open-chrome|独立 Chrome/);
  assert.equal(f.A['pn-br-open-chrome'], undefined);
  rec.data = { enabled: false, status: 'closed', nativeView: true, privateMode: false, isolatedProfile: true, capabilities: {} };
  assert.match(f.env.browserBody(), /本成员独立隔离档案/);
});
function fixture(options = {}) {
  const calls = [], A = {}, P = { sid: 'a', br: {}, body: { querySelector: () => null } };
  let modal, timer;
  const listeners = {};
  const MH = { api: { get: async url => options.get ? options.get(url) : { sessionId: P.sid, status: 'ready', generation: 'new-page' },
    post: async (url, body) => { calls.push({ url, body: plain(body) }); return options.post ? options.post(url, body) : { state: { generation: 'first-page', status: 'ready', url: 'http://local/' }, result: {} }; } },
    emit() {}, toast() {}, icon: () => '', modal: value => { modal = value; } };
  const env = { MH, A, P, enc: encodeURIComponent, esc: value => String(value || '').replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;'),
    render() {}, taskId: () => P.sid, sessionOf: id => ({ id }), visible: () => true, curTab: () => 'browser', setInterval: callback => { timer = callback; },
    document: { activeElement: null, querySelector: () => null, addEventListener: (kind, callback) => { listeners[kind] = callback; } } };
  const from = source.indexOf('  function normUrl('), to = source.indexOf('  /** 概览小面板用', from);
  assert.ok(from > 0 && to > from);
  vm.runInNewContext(source.slice(from, to) + '\nthis.browserBody=browserBody;this.browserAction=browserAction;this.browserRecord=browserRecord;', env);
  return { env, P, A, calls, modal: () => modal, poll: () => timer(), input: (sid, value) => listeners.input({ target: { value, matches: () => true, closest: () => ({ dataset: { browserSid: sid } }) } }) };
}

test('panel renders owner-specific managed screenshots and controls without an independent iframe or shared history', async () => {
  const f = fixture();
  f.P.br.a = { data: { enabled: true, status: 'ready', generation: 'generation-a', revision: 3, url: 'http://local/a',
    capabilities: { modelConnected: true }, snapshot: { elements: [{ selector: '#a', tag: 'input', name: 'A only' }] } }, stamp: 0 };
  f.P.br.b = { data: { enabled: true, status: 'failed', generation: 'generation-b', revision: 7, url: 'http://local/b', error: 'B failure' }, stamp: 0 };
  const a = f.env.browserBody();
  assert.match(a, /sessions\/a\/browser\/frame\?generation=generation-a/);
  assert.match(a, /A only/); assert.doesNotMatch(a, /iframe class=|<iframe|B failure|local\/b/);
  f.P.sid = 'b'; const b = f.env.browserBody();
  assert.match(b, /sessions\/b\/browser\/frame\?generation=generation-b/); assert.match(b, /B failure/);
  assert.doesNotMatch(b, /A only|local\/a/);
});

test('typing modal captures the rendered owner and generation, and rejected stale input remains editable', async () => {
  const f = fixture({ post: async () => { throw new Error('page generation changed'); } });
  f.P.br.a = { data: { generation: 'old-page' }, busy: false, pending: false, stamp: 0 };
  f.A['pn-br-element']({ dataset: { op: 'type', selector: '#entry' }, closest: () => ({ dataset: { generation: 'old-page', document: 'old-document' } }) });
  let submit, closed = false;
  const button = { disabled: false, addEventListener: (_event, fn) => { submit = fn; } };
  const input = { value: 'UNSENT_DRAFT' };
  f.modal().onMount({ querySelector: selector => selector === '[data-browser-type-submit]' ? button : input }, () => { closed = true; });
  f.P.sid = 'b'; f.P.br.a.data = { generation: 'new-page' };
  await submit();
  assert.deepEqual(f.calls, [], 'while another owner is active no input can leave the modal');
  assert.equal(closed, false); assert.equal(button.disabled, false); assert.equal(input.value, 'UNSENT_DRAFT');
  // After returning to the same owner the captured generation and document
  // still have to reach the host, where the stale input is rejected.
  f.P.sid = 'a';
  await submit();
  assert.deepEqual(f.calls, [{ url: '/api/sessions/a/browser/action', body: { op: 'type', args: { selector: '#entry', text: 'UNSENT_DRAFT' }, expectedGeneration: 'old-page', expectedDocument: 'old-document' } }]);
  assert.equal(closed, false); assert.equal(button.disabled, false); assert.equal(input.value, 'UNSENT_DRAFT');
});

test('browser close uses the same owner action and public generation, instead of clearing a global local history', async () => {
  const f = fixture();
  f.P.br.a = { data: { generation: 'generation-a' }, busy: false, pending: false, stamp: 0 };
  await f.env.browserAction('a', 'close');
  assert.deepEqual(f.calls[0], { url: '/api/sessions/a/browser/action', body: { op: 'close', args: {}, expectedGeneration: 'generation-a' } });
});

test('a failed cleanup exposes an enabled close retry even though the revoked page is no longer enabled', () => {
  const f = fixture();
  f.P.br.a = { data: { enabled: false, status: 'failed', generation: 'generation-a', error: 'cleanup unconfirmed' }, stamp: 0 };
  const button = f.env.browserBody().match(/<button[^>]*data-op="close"[^>]*>/)[0];
  assert.doesNotMatch(button, /disabled/);
});

test('focused address editing continues polling confirmed host state and keeps each conversation draft separate', async () => {
  const f = fixture({ post: async () => ({ state: { status: 'closed', enabled: false, generation: 'generation-a', url: 'http://local/actual' } }) });
  f.P.br.a = { data: { status: 'ready', enabled: true, generation: 'generation-a', url: 'http://local/actual' }, busy: false, pending: false, stamp: 0 };
  f.input('a', 'http://local/UNSENT_A'); f.input('b', 'http://local/UNSENT_B');
  f.env.document.activeElement = { closest: () => ({}), matches: () => true };
  await f.poll();
  assert.equal(f.calls[0].body.op, 'snapshot');
  assert.equal(f.P.br.a.data.status, 'closed');
  assert.match(f.env.browserBody(), /value="http:\/\/local\/UNSENT_A"/);
  assert.doesNotMatch(f.env.browserBody(), /UNSENT_B/);
  f.P.sid = 'b'; assert.match(f.env.browserBody(), /value="http:\/\/local\/UNSENT_B"/);
  assert.doesNotMatch(f.env.browserBody(), /UNSENT_A/);
});
