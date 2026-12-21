'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const fs = require('node:fs');
const vm = require('node:vm');
const http = require('node:http');
const { createBrowserHost } = require('../desktop/browser-host.cjs');
const { DesktopBrowserBridge } = require('../app/lib/desktop-browser-bridge.js');

test('host rejects arbitrary server addresses before connecting', () => {
  for (const serverOrigin of ['https://example.org', 'http://localhost/', 'http://127.0.0.1:80/api',
    'http://example.org@127.0.0.1:80/', 'http://127.0.0.1.example.org/']) {
    assert.throws(() => createBrowserHost({ serverOrigin, makeDriver() {}, createBrowserViews() {} }),
      /MH_LOOPBACK_ORIGIN_REQUIRED/);
  }
});

test('preload exposes only layout and event subscription on main loopback app page', () => {
  const ipcRenderer = new EventEmitter();
  const sent = [];
  ipcRenderer.send = (...params) => sent.push(params);
  function load(url, isMainFrame = true) {
    let api;
    const contextBridge = { exposeInMainWorld(name, value) { api = value; } };
    vm.runInNewContext(fs.readFileSync(require.resolve('../desktop/preload.cjs'), 'utf8'), {
      require: () => ({ contextBridge, ipcRenderer }), location: new URL(url), process: { isMainFrame },
    });
    return api;
  }
  assert.equal(load('https://example.org').browserLayout, undefined);
  assert.equal(load('http://127.0.0.1/other').browserLayout, undefined);
  assert.equal(load('http://127.0.0.1/', false).browserLayout, undefined);
  const api = load('http://127.0.0.1:29177/#/thread');
  assert.deepEqual(Object.keys(api).filter(k => /browser/i.test(k)), ['browserLayout', 'onBrowserState']);
  api.browserLayout({ visible: false });
  assert.deepEqual(sent, [['mh-desktop:browser-layout', { visible: false }]]);
  const received = [];
  const unsubscribe = api.onBrowserState(e => received.push(e));
  ipcRenderer.emit('mh-desktop:browser-state', { secret: true }, { action: 'a' });
  unsubscribe();
  ipcRenderer.emit('mh-desktop:browser-state', {}, { action: 'b' });
  assert.deepEqual(received, [{ action: 'a' }]);
});

test('loopback transport runs stopAI during navigation and retires views on backend restart',
  { timeout: 6500 }, async t => {
    const bridge = new DesktopBrowserBridge();
    const signal = new EventEmitter();
    const requests = [], updates = [], notifications = [], calls = [], layouts = [];
    const server = http.createServer(async (req, res) => {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw);
      const token = req.headers['x-mh-browser-host'];
      requests.push({ op: body.op, token, origin: req.headers.origin, cookie: req.headers.cookie, url: req.url });
      try {
        const response = bridge.request(token, body, res);
        if (body.op === 'poll') signal.emit('poll');
        res.end(JSON.stringify(await response));
      } catch (err) {
        res.writeHead(err.statusCode || 500);
        res.end('{}');
      }
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const bind = generation => bridge.create({ sessionId: 'chat', generation, profile: 'test',
      onState: state => updates.push(state) });
    let disposed = 0;
    const host = createBrowserHost({
      serverOrigin: 'http://127.0.0.1:' + server.address().port,
      makeDriver() {},
      notify(event) { notifications.push(event); signal.emit('notify'); },
      createBrowserViews({ onState }) {
        let rejectNavigation;
        return {
          dispose() { disposed++; },
          layout: box => layouts.push(box),
          async run(cmd) {
            calls.push(cmd.op);
            if (cmd.op === 'navigate') {
              onState({ sessionId: cmd.sessionId, generation: cmd.generation, action: 'navigate', title: 'hidden' });
              return new Promise((_, reject) => { rejectNavigation = reject; });
            }
            if (cmd.op === 'stopAI') rejectNavigation(Error('interrupted'));
            if (cmd.op === 'click') throw Error('stale element');
            return { result: { done: true }, state: { status: 'ready' } };
          },
        };
      },
    });
    t.after(async () => {
      await host.dispose();
      bridge.disconnect();
      server.closeAllConnections();
      server.close();
    });
    await once(signal, 'poll');
    const first = bind('first');
    const event = once(signal, 'notify');
    const nav = assert.rejects(first.run('navigate', {}, 'ai'), /已停止/);
    await event;
    assert.deepEqual(updates[0], { action: 'navigate', title: 'hidden' });
    assert.deepEqual(notifications[0], { sessionId: 'chat', generation: 'first', action: 'navigate' });
    host.layout({ visible: true, x: NaN, y: 0, width: 1, height: 1 });
    host.layout({ visible: false });
    assert.deepEqual(layouts, [{ visible: false }]);
    const stopped = await first.run('stopAI');
    await nav;
    assert.deepEqual(stopped, { result: { done: true }, state: { status: 'ready' } });
    await assert.rejects(first.run('click'), /stale element/);
    const newPoll = once(signal, 'poll');
    bridge.disconnect();
    await newPoll;
    await bind('second').run('enable');
    assert.equal(disposed, 1);
    assert.deepEqual(calls, ['navigate', 'stopAI', 'click', 'enable']);
    await host.dispose();
    assert.equal(disposed, 2);
    assert.equal(bridge.connected, false);
    assert.equal(requests.at(-1).op, 'detach');
    assert.equal(new Set(requests.map(r => r.token)).size, 1);
    assert.ok(requests.every(r => !r.origin && !r.cookie && r.url === '/api/desktop/browser-bridge'));
  });
