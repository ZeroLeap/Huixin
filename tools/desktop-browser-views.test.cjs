'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { setImmediate: tick } = require('node:timers/promises');
const { createBrowserViews, cleanUserAgent } = require('../desktop/browser-views.cjs');

const base = { sessionId: 'lane-a', generation: 'gen-a', profile: 'member-a', actor: 'user' };
const box = { ...base, x: 100, y: 20, width: 800, height: 600, visible: true };
const url = 'https://example.test/';
const ai = { actor: 'ai' };

function fixture(t) {
  const partitions = new Map(), pages = [], events = [], children = new Set();
  function fromPartition(key) {
    if (!partitions.has(key)) {
      const cookieEvents = new EventEmitter();
      const session = Object.assign(new EventEmitter(), {
        key, cleared: [], flushes: 0, storageFlushes: 0,
        ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) 彗心/0.1.0 Chrome/130.0.6723.191 Electron/33.4.11 Safari/537.36',
        getUserAgent() { return this.ua; },
        setUserAgent(next) { this.ua = next; },
        cookies: Object.assign(cookieEvents, { async flushStore() { session.flushes++; } }),
        flushStorageData() { this.storageFlushes++; },
        setPermissionCheckHandler(fn) { this.check = fn; },
        setPermissionRequestHandler(fn) { this.permission = fn; },
        webRequest: { onBeforeRequest(fn) { this.request = fn; } },
        async clearStorageData() { this.cleared.push('data'); },
        async clearCache() { this.cleared.push('cache'); },
        async clearAuthCache() { this.cleared.push('auth'); },
      });
      partitions.set(key, session);
    }
    return partitions.get(key);
  }
  class WebContentsView {
    constructor({ webPreferences }) {
      this.webContents = Object.assign(new EventEmitter(), {
        prefs: webPreferences, focused: false,
        isFocused() { return this.focused; },
        isDestroyed() { return this.dead; },
        setWindowOpenHandler(fn) { this.popup = fn; },
        async loadURL(target) {
          this.emit('did-start-navigation', {}, target, false, true);
          this.emit('did-navigate', {}, target);
          this.emit('page-title-updated', {}, 'Example');
        },
        close() { this.dead = true; this.emit('destroyed'); },
      });
      pages.push(this.webContents);
    }
    getBounds() { return this.bounds; }
    setBounds(bounds) { this.bounds = bounds; this.webContents.bounds = bounds; }
  }
  const win = {
    webContents: { getZoomFactor: () => 1.25 },
    getContentBounds: () => ({ width: 900, height: 650 }),
    contentView: {
      addChildView(view) { children.add(view); },
      removeChildView(view) { assert.ok(children.delete(view)); },
    },
  };
  const views = createBrowserViews({
    electron: { WebContentsView, session: { fromPartition } }, win,
    serverOrigin: 'http://127.0.0.1:8809', onState: state => events.push(state),
    makeDriver(wc, hooks) {
      return {
        async run(op, args, ctx) {
          if (ctx.actor === 'ai') hooks.onAction({ op, x: 20, y: 30 });
          if (op === 'navigate') await wc.loadURL(args.url);
          if (wc.pending) await wc.pending(ctx);
          ctx.checkActive();
          return { op };
        },
        stopAI() { wc.stopped = true; },
        dispose() { wc.disposed = true; },
      };
    },
  });
  t.after(() => views.dispose());
  const run = (op, args, overrides) => views.run({ ...base, op, args, ...overrides });
  return { views, pages, children, events, run };
}

test('native bounds use shell zoom and clipping, with one visible tab and no focus calls', async t => {
  const { views, pages, children, events, run } = fixture(t);
  views.layout(box);
  const opened = await run('navigate', { url }, ai);
  const [first] = children;
  assert.deepEqual(first.bounds, { x: 125, y: 25, width: 775, height: 625 });
  assert.ok(events.some(e => e.action?.op === 'navigate'));
  assert.ok([...events, opened.state].every((event, i) => event.seq > (events[i - 1]?.seq || 0)));
  pages[0].focused = true;
  assert.equal(views.isFocused(), true);
  const next = await run('newTab', { url: url + 'other' });
  assert.equal(next.result.tabs.length, 2);
  assert.equal(views.isFocused(), false);
  assert.equal(children.size, 1);
  assert.equal([...children][0].webContents, pages[1]);
  await run('switchTab', { tabId: opened.state.activeTabId });
  views.layout({ ...box, generation: 'old' });
  assert.ok(children.has(first));
  views.layout({ visible: false });
  assert.equal(children.size, 0);
  views.layout(box);
  assert.ok(children.has(first));
  await run('closeTab', { tabId: next.state.activeTabId });
  const empty = await run('closeTab', { tabId: opened.state.activeTabId });
  assert.equal(empty.state.status, 'idle');
  assert.ok(pages.every(p => p.dead && p.disposed));
  assert.equal(children.size, 0);
  assert.equal((await run('navigate', { url })).state.tabs.length, 1);
});

test('independent persistent profiles survive reopening, temporary sessions do not', async t => {
  const { run, pages } = fixture(t);
  await run('navigate', { url });
  const profile = pages[0].prefs.session;
  assert.match(profile.key, /^persist:mh-browser-/);
  const other = { sessionId: 'b', generation: 'gen-b' };
  await run('navigate', { url }, other);
  await assert.rejects(run('clearProfile'), /其他会话/);
  await run('close', {}, other);
  await run('close');
  const reentry = { generation: '2' };
  await run('navigate', { url }, reentry);
  assert.equal(pages[2].prefs.session, profile);
  await run('navigate', { url }, { ...other, profile: 'member-b' });
  assert.notEqual(pages[3].prefs.session, profile);
  await assert.rejects(run('clearProfile', {}, { ...reentry, ...ai }), /用户/);
  assert.equal((await run('clearProfile', {}, reentry)).result.cleared, true);
  assert.deepEqual(profile.cleared, ['data', 'cache', 'auth']);
  assert.deepEqual(pages[3].prefs.session.cleared, []);
  for (const generation of ['3', '4']) {
    const options = { privateMode: true, generation };
    await run('navigate', { url }, options);
    assert.doesNotMatch(pages.at(-1).prefs.session.key, /^persist:/);
    await run('close', {}, options);
  }
  assert.notEqual(pages[4].prefs.session, pages[5].prefs.session);
});

test('AI can open a full-sized background page before the first panel measurement', async t => {
  const { run, pages, views, children } = fixture(t);
  await run('navigate', { url }, ai);
  assert.equal(children.size, 0);
  assert.deepEqual(pages[0].bounds, { x: 0, y: 0, width: 1024, height: 720 });
  views.layout(box);
  assert.equal(children.size, 1);
  assert.deepEqual(pages[0].bounds, { x: 125, y: 25, width: 775, height: 625 });
});

test('repeated panel measurements and unchanged page metadata do not invalidate the guest', async t => {
  const { run, views, pages, events } = fixture(t);
  views.layout(box);
  await run('navigate', { url });
  const original = pages[0].bounds;
  const count = events.length;
  views.layout({ ...box });
  views.layout({ ...box, width: box.width + 1 }); // still clipped at the same window edge
  pages[0].emit('page-title-updated', {}, 'Example');
  assert.equal(events.length, count);
  assert.equal(pages[0].bounds, original);
  views.layout({ ...box, width: 400 });
  assert.equal(pages[0].bounds.width, 500);
  pages[0].emit('page-title-updated', {}, 'Changed');
  assert.equal(events.at(-1).title, 'Changed');
});

test('clearing waits for asynchronous guest destruction before deleting storage', async t => {
  const { run, pages } = fixture(t);
  await run('navigate', { url });
  const [page] = pages, finishClose = page.close.bind(page);
  page.close = () => { page.closing = true; };
  const clear = run('clearProfile');
  assert.ok(page.closing);
  assert.deepEqual(page.prefs.session.cleared, []);
  await assert.rejects(run('navigate', { url }, { generation: 'B' }), /正在清理/);
  finishClose();
  await clear;
  assert.deepEqual(page.prefs.session.cleared, ['data', 'cache', 'auth']);
});

test('untrusted pages are sandboxed, cannot reach the host and open safe links only in native tabs', async t => {
  const { run, pages } = fixture(t);
  for (const target of ['file:///test', 'javascript:0', 'http://localhost:8809/', 'http://127.1:8809/']) {
    await assert.rejects(run('navigate', { url: target }), /地址/);
  }
  await run('navigate', { url });
  const [page] = pages;
  const { session, sandbox, nodeIntegration, contextIsolation, preload } = page.prefs;
  assert.deepEqual([sandbox, nodeIntegration, contextIsolation, preload], [true, false, true, undefined]);
  assert.equal(session.check(), false);
  session.permission(page, 'media', ok => assert.equal(ok, false));
  let prevented = 0;
  const event = { preventDefault() { prevented++; } };
  session.emit('will-download', event);
  page.emit('will-navigate', event, 'file:///test');
  page.emit('will-redirect', event, 'http://127.0.0.1:8809/', false, true);
  assert.equal(prevented, 3);
  for (const [target, blocked] of [['ws://[::1]:8809/path', true], ['http://localhost.:8809/', true],
    ['http://127.0.0.1:5443/', false], [url, false]]) {
    session.webRequest.request({ url: target, resourceType: 'xhr' }, result => assert.equal(result.cancel, blocked));
  }
  assert.equal(page.popup({ url: 'file:///test' }).action, 'deny');
  assert.equal(page.popup({ url: url + 'link' }).action, 'deny');
  await tick();
  const { result, state } = await run('tabs');
  assert.equal(result.tabs.length, 2);
  assert.equal(state.url, url + 'link');
});

test('a target=_blank click completes successfully and a stopped click discards its pending popup', async t => {
  const { run, pages } = fixture(t);
  await run('navigate', { url });
  pages[0].pending = () => {
    pages[0].popup({ url: url + 'link' });
    return tick();
  };
  const { state, result } = await run('click', {}, ai);
  assert.equal(result.op, 'click');
  assert.equal(state.tabs.length, 2);
  assert.equal(state.url, url + 'link');
  pages[1].pending = () => {
    pages[1].popup({ url: url + 'discard' });
    return tick();
  };
  const pending = run('click', {}, ai);
  await run('stopAI');
  await assert.rejects(pending, /停止/);
  assert.equal(pages.length, 2);
});

test('stop interrupts an outstanding AI operation even after resume, without closing the user page', async t => {
  const { run, pages } = fixture(t);
  await run('navigate', { url });
  let unblock, signal;
  pages[0].pending = ctx => new Promise(resolve => { signal = ctx.signal; unblock = resolve; });
  const current = run('wait', {}, ai);
  await run('stopAI');
  assert.ok(signal.aborted && pages[0].stopped && !pages[0].dead);
  delete pages[0].pending;
  await assert.rejects(run('resumeAI', {}, ai), /用户/);
  await assert.rejects(run('click', {}, ai), /停止/);
  assert.equal((await run('snapshot')).result.op, 'snapshot');
  await run('resumeAI');
  unblock();
  await assert.rejects(current, /停止/);
  assert.equal((await run('click', {}, ai)).result.op, 'click');
});

test('late requests and document changes cannot redirect input to a replacement page', async t => {
  const { run, pages } = fixture(t);
  const { state } = await run('navigate', { url });
  for (const stale of [{ generation: 'old' }, { profile: 'member-b' }, { privateMode: true }, { tabId: 'other' }])
    await assert.rejects(run('click', {}, { ...ai, ...stale }), /更换/);
  pages[0].pending = () => pages[0].loadURL(url + 'redirect');
  await assert.rejects(run('type', {}, ai), /页面已更新/);
  await assert.rejects(run('click', {}, { ...ai, expectedDocument: state.documentId }), /文档已更新/);
});

test('transparent floating Stop pill overlays the live page without resizing it and aborts AI on click', async t => {
  const { views, pages, children, events, run } = fixture(t);
  // Enable transparent overlay support on the mock WebContentsView
  const BaseView = [...pages].length ? null : null;
  const proto = Object.getPrototypeOf(await (async () => {
    views.layout(box);
    await run('navigate', { url });
    return [...children][0];
  })());
  proto.setBackgroundColor = function (bg) { this.bg = bg; };
  t.after(() => { delete proto.setBackgroundColor; });
  const tabView = [...children][0];
  const initialBounds = { ...tabView.bounds };
  views.layout({ ...box, aiActive: true });
  assert.equal(children.size, 2, 'floating Stop overlay mounts above tab view');
  assert.deepEqual(tabView.bounds, initialBounds, 'showing floating Stop overlay never resizes the webpage');
  const overlayView = [...children].find(v => v !== tabView);
  assert.equal(overlayView.bg, '#00000000');
  assert.equal(overlayView.webContents.prefs.javascript, false);
  let prevented = false;
  overlayView.webContents.emit('will-navigate', { preventDefault() { prevented = true; } }, 'https://mh-stop.invalid/');
  assert.equal(prevented, true);
  assert.equal(children.size, 1, 'clicking Stop immediately detaches the floating pill');
  assert.equal(events.at(-1).stopRequested, true);
  await assert.rejects(run('click', {}, ai), /停止/);
});

test('guest session strips non-ASCII app and Electron UA tokens, permits storage-access check, and ignores same-document replaceState churn', async t => {
  const { run, pages, events } = fixture(t);
  const { state } = await run('navigate', { url });
  const [page] = pages;
  const ses = page.prefs.session;
  assert.equal(
    ses.ua,
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.6723.191 Safari/537.36'
  );
  assert.match(ses.ua, /^[\x20-\x7e]+$/);
  assert.equal(cleanUserAgent('Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko) huixin-desktop/0.1.0 Chrome/130.0.0.0 Electron/33.4.11 Safari/537.36'),
    'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36');
  assert.equal(ses.check(page, 'storage-access'), true);
  assert.equal(ses.check(page, 'top-level-storage-access'), true);
  assert.equal(ses.check(page, 'media'), false);
  assert.equal(ses.check(page, 'notifications'), false);
  assert.equal(ses.check(), false);

  const docBefore = state.documentId;
  const countBefore = events.length;
  // Subframe navigation and same-document replaceState must not reset status or rotate documentId.
  page.emit('did-start-navigation', { isMainFrame: false, isSameDocument: false }, url + 'iframe', false, false);
  page.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true }, url, true, true);
  page.emit('did-navigate-in-page', { isMainFrame: true }, url, true);
  assert.equal(events.length, countBefore);
  assert.equal((await run('tabs')).state.documentId, docBefore);
  // Real SPA route change to a different URL still rotates documentId.
  page.emit('did-navigate-in-page', { isMainFrame: true }, url + 'next-route', true);
  const afterRoute = (await run('tabs')).state;
  assert.equal(afterRoute.url, url + 'next-route');
  assert.notEqual(afterRoute.documentId, docBefore);
});

test('persistent sessions flush cookies and storage on close and dispose, while private sessions and clearProfile do not', async t => {
  const { views, run, pages } = fixture(t);
  await run('navigate', { url });
  const persisted = pages[0].prefs.session;
  assert.equal(persisted.flushes, 0);
  await run('close');
  assert.equal(persisted.flushes, 1);
  assert.equal(persisted.storageFlushes, 1);

  await run('navigate', { url }, { generation: 'priv', privateMode: true });
  const ephemeral = pages[1].prefs.session;
  await run('close', {}, { generation: 'priv', privateMode: true });
  assert.equal(ephemeral.flushes, 0);

  await run('navigate', { url }, { generation: 'reopen' });
  await views.dispose();
  assert.equal(persisted.flushes, 2);
  assert.equal(persisted.storageFlushes, 2);
});
