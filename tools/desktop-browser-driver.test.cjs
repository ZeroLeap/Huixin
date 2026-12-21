'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const vm = require('node:vm');
const { makeDriver } = require('../desktop/browser-driver.cjs');

function fixture(handle = () => undefined, getDocumentId = () => 'original') {
  const url = 'https://example.test/page';
  const calls = [], events = [];
  let attached = false;
  const cdp = Object.assign(new EventEmitter(), {
    attach() { attached = true; },
    detach() { attached = false; this.emit('detach'); },
    isAttached: () => attached,
    async sendCommand(method, args) {
      calls.push({ method, args });
      const override = handle(method, args);
      if (override !== undefined) return override;
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main', url } } };
      if (method === 'Page.createIsolatedWorld') return { executionContextId: 11 };
      if (method === 'Runtime.evaluate') {
        assert.equal(args.contextId, 11);
        if (args.expression.includes('const data = (() =>')) {
          return { result: { value: { rect: { x: 5, y: 10, width: 10, height: 8 }, data: { x: 10, y: 14 } } } };
        }
        return { result: { value: true } };
      }
      return {};
    },
  });
  const wc = Object.assign(new EventEmitter(), { debugger: cdp, getURL: () => url, isDestroyed: () => false });
  const driver = makeDriver(wc, {
    getDocumentId,
    allowURL: href => new URL(href).origin === 'https://example.test',
    onAction: event => events.push(event),
  });
  return { driver, calls, events, cdp, wc };
}

test('guest navigation follows a replacement document once and rejects stale or blocked reads', async t => {
  let url = 'https://example.test/start', doc = 0, loads = 0;
  const { driver, wc, cdp, calls } = fixture(undefined, () => doc);
  t.after(() => driver.dispose());
  wc.getURL = () => url;
  wc.executeJavaScriptInIsolatedWorld = async world => {
    assert.equal(world, 1002);
    return { url };
  };
  wc.loadURL = async () => {
    loads++;
    wc.emit('did-navigate');
    wc.emit('dom-ready');
    wc.emit('did-start-navigation', {}, 'https://example.test/ready', false, true);
    setTimeout(() => {
      url = 'https://example.test/ready';
      doc++;
      wc.emit('did-navigate');
      wc.emit('dom-ready');
    }, 120);
    throw Object.assign(Error('replaced'), { code: 'ERR_ABORTED' });
  };
  assert.deepEqual(await driver.run('navigate', { url }), { url: 'https://example.test/ready' });
  assert.equal(loads, 1);
  assert.equal(calls.length, 0);
  assert.equal(cdp.isAttached(), false);
  assert.deepEqual(wc.eventNames(), []);
  wc.executeJavaScriptInIsolatedWorld = async () => { doc++; return { url }; };
  await assert.rejects(driver.run('snapshot'), { code: 'BROWSER_DOCUMENT_CHANGED' });
  url = 'http://127.0.0.1:8809/';
  await assert.rejects(driver.run('snapshot'), /不允许/);
  cdp.attach();
  await assert.rejects(driver.run('snapshot'), /其他调试器/);
  assert.equal(cdp.isAttached(), true);
});

test('cancel and failure remove login listeners without replaying the URL', async t => {
  const { driver, wc } = fixture();
  t.after(() => driver.dispose());
  const url = 'https://example.test/login';
  let loads = 0;
  const worlds = [];
  wc.executeJavaScriptInIsolatedWorld = async world => { worlds.push(world); };
  wc.loadURL = async () => {
    loads++;
    if (loads === 1) queueMicrotask(() => driver.stopAI());
    else wc.emit('did-fail-load', {}, -105, 'failed', url, true);
  };
  await assert.rejects(driver.run('navigate', { url }, { actor: 'ai' }), { code: 'BROWSER_STOPPED' });
  assert.deepEqual(wc.eventNames(), []);
  await assert.rejects(driver.run('navigate', { url }), /-105/);
  assert.deepEqual(wc.eventNames(), []);
  assert.equal(loads, 2);
  assert.deepEqual(worlds, [1001], 'only stopAI visual cleanup, no document read');
});

test('failed focus cleanup releases debugger, mobile emulation retains it until desktop mode', async t => {
  const { driver, cdp } = fixture((method, args) => {
    if (method === 'Emulation.setFocusEmulationEnabled' && !args.enabled) throw Error('cleanup failed');
  });
  t.after(() => driver.dispose());
  await assert.rejects(driver.run('press', { key: 'Tab' }), /cleanup failed/);
  assert.equal(cdp.isAttached(), false);
  await driver.run('viewport', { mode: 'mobile' });
  assert.equal(cdp.isAttached(), true);
  await driver.run('viewport', { mode: 'desktop' });
  assert.equal(cdp.isAttached(), false);
});

test('driver rejects internal URLs, arbitrary CDP/JS and non-allowlisted keys', async () => {
  const { driver, calls } = fixture();
  for (const url of ['file:///tmp/page', 'https://example.test:1234/page', 'javascript:alert(1)'])
    await assert.rejects(driver.run('navigate', { url }));
  await assert.rejects(driver.run('evaluate', { expression: '1' }), /不支持/);
  await assert.rejects(driver.run('press', { key: 'Control+V' }), /不支持/);
  assert.ok(!calls.some(c => /^(Runtime|Page|Input)\./.test(c.method)));
  driver.dispose();
});

test('typing uses isolated page context, never focuses the host, and publishes no typed text', async () => {
  const { driver, calls, events, cdp } = fixture();
  const result = await driver.run('type', { selector: '#test', text: '模拟文本' }, { actor: 'ai' });
  assert.equal(result.verified, true);
  assert.deepEqual(calls.filter(c => c.method.startsWith('Emulation.')).map(c => c.args.enabled), [true, false]);
  assert.equal(calls.filter(c => c.method === 'Input.insertText').length, 1);
  assert.equal(events.at(-1).x, 10);
  assert.equal(events.at(-1).y, 14);
  assert.doesNotMatch(JSON.stringify([result, events]), /模拟文本|#test/);
  driver.dispose();
  assert.equal(cdp.isAttached(), false);
  await assert.rejects(driver.run('snapshot'), { code: 'BROWSER_STOPPED' });
});

test('stop interrupts unresponsive CDP, releases a held button off-target and permits manual actions', async () => {
  const { driver, calls } = fixture((method, args) => {
    if (method === 'Input.dispatchMouseEvent' && args.type === 'mousePressed') {
      queueMicrotask(() => driver.stopAI());
      return new Promise(() => {});
    }
  });
  await assert.rejects(driver.run('click', { selector: '#test' }, { actor: 'ai' }), { code: 'BROWSER_STOPPED' });
  assert.deepEqual(calls.filter(c => c.method === 'Input.dispatchMouseEvent').map(c => [c.args.type, c.args.x]),
    [['mousePressed', 10], ['mouseReleased', -1]]);
  await driver.run('press', { key: 'Tab' }, { actor: 'user' });
  assert.equal(calls.filter(c => c.method === 'Input.dispatchKeyEvent').length, 2);
  driver.dispose();
});

test('changing the active document cancels text dispatch and resets page focus emulation', async () => {
  let active = true;
  const { driver, calls } = fixture(method => {
    if (method === 'Runtime.evaluate') active = false;
  });
  await assert.rejects(driver.run('type', { selector: '#test', text: '模拟文本' },
    { actor: 'ai', checkActive: () => active }), { code: 'BROWSER_STOPPED' });
  assert.ok(!calls.some(c => c.method === 'Input.insertText'));
  assert.equal(calls.at(-1).args.enabled, false);
  driver.dispose();
});

test('an unavailable isolated world never falls back to executing in the page world', async () => {
  const { driver, calls } = fixture(method => method === 'Page.createIsolatedWorld' ? {} : undefined);
  await assert.rejects(driver.run('snapshot', {}, { actor: 'ai' }), /隔离/);
  assert.ok(!calls.some(c => c.method === 'Runtime.evaluate'));
  driver.dispose();
});

test('external abort interrupts a stalled command without affecting a later operation', async () => {
  const controller = new AbortController();
  const { driver } = fixture(method => {
    if (method === 'Page.captureScreenshot') {
      queueMicrotask(() => controller.abort());
      return new Promise(() => {});
    }
  });
  await assert.rejects(driver.run('screenshot', {}, { actor: 'ai', signal: controller.signal }),
    { code: 'BROWSER_STOPPED' });
  await driver.run('snapshot', {}, { actor: 'ai' });
  driver.dispose();
});

test('automatic and explicit reads preserve the last pointer event and do not inject more markers', async () => {
  const { driver, calls, events } = fixture((method, args) => {
    if (method === 'Page.captureScreenshot') return { data: 'aW1hZ2U=' };
    if (method === 'Runtime.evaluate' && args.expression.includes('width: innerWidth, height: innerHeight'))
      return { result: { value: { width: 800, height: 400 } } };
  });
  const ai = { actor: 'ai' };
  await driver.run('hoverAt', { x: 799, y: 399 }, ai);
  const pointer = events.at(-1);
  assert.equal(pointer.x, 799);
  assert.equal(pointer.y, 399);
  await driver.run('snapshot', {}, ai);
  await driver.run('screenshot', {}, ai);
  assert.equal(events.at(-1), pointer);
  assert.equal(calls.filter(c => c.args.expression?.includes('function marker(')).length, 1);
  driver.dispose();
});

test('stale viewport blocks all native coordinate operations before a marker or input can be sent', async () => {
  const { driver, calls } = fixture((method, args) => {
    if (method !== 'Runtime.evaluate') return;
    const value = vm.runInNewContext(args.expression, {
      innerWidth: 640, innerHeight: 480, document: { elementFromPoint: () => ({ closest: () => null }) },
    });
    return { result: { value } };
  });
  for (const op of ['clickAt', 'hoverAt', 'dragAt']) {
    await assert.rejects(driver.run(op, {
      x: 100, y: 50, targetX: 150, targetY: 40, expectedViewport: { width: 800, height: 480 },
    }, { actor: 'ai' }), /视口|尺寸/);
  }
  assert.ok(!calls.some(c => c.method.startsWith('Input.') || c.args.expression?.includes('function marker(')));
  driver.dispose();
});

test('page change during a marker or focus setup prevents stale pointer, wheel and keyboard input', async () => {
  for (const op of ['click', 'hover', 'type', 'drag', 'scroll', 'press']) {
    let doc = 'a';
    const { driver, calls } = fixture((method, args) => {
      if ((method === 'Runtime.evaluate' && args.expression.includes('function marker(')) ||
          (op === 'press' && method === 'Emulation.setFocusEmulationEnabled')) doc = 'b';
      if (op === 'scroll' && method === 'Runtime.evaluate') return { result: { value: { x: 100, y: 50 } } };
    }, () => doc);
    await assert.rejects(driver.run(op, {
      selector: '#test', text: 'test', key: 'Enter', targetSelector: '#target', deltaY: 100,
    }, { actor: 'ai' }), { code: 'BROWSER_DOCUMENT_CHANGED' });
    assert.ok(!calls.some(c => c.method.startsWith('Input.')), op);
    driver.dispose();
  }
});

test('navigation after pointer-down prevents both old coordinates and cleanup from reaching another document', async () => {
  let doc = 'a';
  const { driver, calls } = fixture((method, args) => {
    if (method === 'Input.dispatchMouseEvent' && args.type === 'mousePressed') doc = 'b';
  }, () => doc);
  await assert.rejects(driver.run('click', { selector: '#test' }, { actor: 'ai' }), { code: 'BROWSER_DOCUMENT_CHANGED' });
  assert.deepEqual(calls.filter(c => c.method.startsWith('Input.')).map(c => c.args.type), ['mousePressed']);
  driver.dispose();
});

test('normal link navigation on click and form navigation on Enter do not request a retry', async () => {
  let doc = 1;
  const { driver, calls } = fixture((method, args) => {
    if (args.type === 'mouseReleased' || args.type === 'keyDown') ++doc;
  }, () => doc);
  assert.ok((await driver.run('click', { selector: '#link' }, { actor: 'ai' })).clicked);
  assert.ok((await driver.run('press', { key: 'Enter' }, { actor: 'ai' })).dispatched);
  assert.deepEqual(calls.filter(c => c.method.startsWith('Input.')).map(c => c.args.type),
    ['mousePressed', 'mouseReleased', 'keyDown']);
  driver.dispose();
});

test('consecutive AI pointer actions carry previous coordinates for continuous gliding and synchronize visible clicks', async () => {
  let doc = 'doc-1';
  const markerExprs = [], order = [];
  const url = 'https://example.test/page';
  let attached = false;
  const cdp = Object.assign(new EventEmitter(), {
    attach() { attached = true; },
    detach() { attached = false; this.emit('detach'); },
    isAttached: () => attached,
    async sendCommand(method, args) {
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main', url } } };
      if (method === 'Page.createIsolatedWorld') return { executionContextId: 11 };
      if (method === 'Runtime.evaluate') {
        if (args.expression.includes('function marker(')) {
          markerExprs.push(args.expression);
          order.push('marker:' + Date.now());
          return { result: { value: { glideMs: 60 } } };
        }
        return { result: { value: { width: 800, height: 600 } } };
      }
      if (method === 'Input.dispatchMouseEvent') order.push(args.type + ':' + Date.now());
      return {};
    },
  });
  const wc = { debugger: cdp, getURL: () => url, isDestroyed: () => false };
  const driver = makeDriver(wc, {
    getDocumentId: () => doc,
    allowURL: () => true,
    visible: () => true,
  });
  const ai = { actor: 'ai' };
  await driver.run('clickAt', { x: 120, y: 80 }, ai);
  assert.match(markerExprs[0], /null,\{"op":"clickAt"\}\)$/, 'first click on document has no previous coordinate');
  const markerAt = Number(order[0].split(':')[1]);
  const pressAt = Number(order.find(x => x.startsWith('mousePressed:')).split(':')[1]);
  assert.ok(pressAt - markerAt >= 45, 'visible click waits for cursor glide before dispatching mousePressed');

  await driver.run('clickAt', { x: 420, y: 260 }, ai);
  assert.match(markerExprs[1], /\{"x":120,"y":80\},\{"op":"clickAt"\}\)$/, 'second click glides continuously from first click position');

  // Mid-glide stop immediately aborts before mousePressed reaches the page
  const pending = driver.run('clickAt', { x: 600, y: 300 }, ai);
  setTimeout(() => driver.stopAI(), 15);
  await assert.rejects(pending, { code: 'BROWSER_STOPPED' });

  // New document resets prior pointer coordinate so cursor never glides from a stale page
  doc = 'doc-2';
  await driver.run('clickAt', { x: 200, y: 150 }, ai);
  assert.match(markerExprs.at(-1), /null,\{"op":"clickAt"\}\)$/);
  driver.dispose();
});

test('native reload, back and forward never attach CDP debugger or inject HUD DOM into the page', async t => {
  let url = 'https://example.test/page2';
  const worlds = [], history = [{ url: 'https://example.test/page1' }, { url: 'https://example.test/page2' }];
  let idx = 1;
  const { driver, wc, cdp, calls } = fixture(undefined, () => url);
  t.after(() => driver.dispose());
  wc.getURL = () => url;
  wc.executeJavaScriptInIsolatedWorld = async (world, scripts) => {
    worlds.push({ world, code: scripts[0]?.code || '' });
    return { url };
  };
  wc.loadURL = async next => {
    url = next;
    wc.emit('did-navigate');
    wc.emit('dom-ready');
  };
  wc.reload = () => {
    wc.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
    wc.emit('did-navigate');
    wc.emit('dom-ready');
  };
  wc.navigationHistory = {
    getActiveIndex: () => idx,
    getEntryAtIndex: i => history[i] || null,
    goBack() {
      idx--;
      url = history[idx].url;
      wc.emit('did-navigate');
      wc.emit('dom-ready');
    },
    goForward() {
      idx++;
      url = history[idx].url;
      wc.emit('did-navigate');
      wc.emit('dom-ready');
    },
  };
  assert.deepEqual(await driver.run('reload', {}, { actor: 'ai' }), { url: 'https://example.test/page2' });
  assert.deepEqual(await driver.run('back', {}, { actor: 'user' }), { url: 'https://example.test/page1' });
  assert.deepEqual(await driver.run('forward', {}, { actor: 'user' }), { url: 'https://example.test/page2' });
  assert.deepEqual(await driver.run('snapshot', {}, { actor: 'ai' }), { url: 'https://example.test/page2' });
  assert.equal(cdp.isAttached(), false);
  assert.equal(calls.length, 0);
  assert.ok(worlds.every(w => w.world === 1002 && !w.code.includes('data-mh-ai-hud')));
});
