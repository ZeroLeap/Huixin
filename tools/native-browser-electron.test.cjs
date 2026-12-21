'use strict';

// Run with node --test. Electron is a separate, hidden test shell. It never
// starts the desktop entry point, the workstation backend or a real account.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { once } = require('node:events');

async function bridgeRoundTrip(electron, win, url) {
  const { ManagedBrowserManager } = require('../app/lib/managed-browser.js');
  const { createBrowserHost } = require('../desktop/browser-host.cjs');
  const session = { id: 'bridge', engine: 'codex', project: 'fixture' };
  const manager = new ManagedBrowserManager({
    getSession: id => id === session.id ? session : null,
    createBrowser: () => assert.fail('must use the native view, never an external browser'),
  });
  // Only expose the desktop bridge, without starting the application backend.
  let connected;
  const ready = new Promise(resolve => { connected = resolve; });
  const server = http.createServer(async (req, res) => {
    if (req.url !== '/api/desktop/browser-bridge' || req.method !== 'POST') return res.writeHead(404).end();
    try {
      let raw = '';
      req.setEncoding('utf8');
      for await (const part of req) raw += part;
      const reply = manager.desktop.request(req.headers['x-mh-browser-host'], JSON.parse(raw), res);
      if (manager.desktop.connected) connected();
      res.end(JSON.stringify(await reply));
    } catch (e) { res.writeHead(e.statusCode || 500).end(); }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const host = createBrowserHost({ electron, win, serverOrigin: 'http://127.0.0.1:' + server.address().port });
  try {
    await ready;
    await manager.prepare(session.id, session.engine, { mcpServerNames: ['mh_browser'] });
    const { env } = manager.integration(session.id, session.engine).codex;
    const ai = async (op, args = {}) => {
      const res = await fetch(env.MH_BROWSER_BRIDGE_URL, { method: 'POST',
        headers: { authorization: 'Bearer ' + env.MH_BROWSER_BRIDGE_TOKEN }, body: JSON.stringify({ op, args }) });
      const reply = await res.json();
      if (!res.ok) throw Error(reply.error);
      return reply;
    };
    const { state } = await ai('navigate', { url });
    assert.equal(state.nativeView, true);
    assert.equal(state.privateMode, false);
    host.layout({ sessionId: session.id, generation: state.generation, x: 400, y: 80, width: 600, height: 500, visible: true });
    const page = win.contentView.children.find(view => view.webContents?.getURL() === url)?.webContents;
    assert.ok(page);
    await ai('type', { selector: '#entry', text: '真实回环' });
    await ai('click', { selector: '#go' });
    assert.equal(await page.executeJavaScript('document.querySelector("p").textContent'), '真实回环');
    // A local muted video with a green frame. No green pixels elsewhere in
    // this fixture, and the backing canvas is never attached to the DOM.
    await page.executeJavaScript(`(async () => {
      const video = document.createElement('video'), canvas = document.createElement('canvas');
      video.muted = true;
      video.style.cssText = "position:fixed;left:120px;top:150px;width:200px;height:100px";
      video.onclick = e => { if (e.isTrusted) document.querySelector('p').textContent = 'video clicked'; };
      document.body.append(video);
      const ctx = canvas.getContext('2d');
      video.srcObject = canvas.captureStream(10);
      ctx.fillStyle = '#00ff00';
      const interval = setInterval(() => ctx.fillRect(0, 0, canvas.width, canvas.height), 60);
      try {
        await Promise.race([video.play(), new Promise((_, reject) =>
          setTimeout(() => reject(Error('Timed out starting local video: readyState=' + video.readyState)), 6000))]);
        await new Promise(resolve => setTimeout(resolve, 300));
      } finally { clearInterval(interval); }
    })()`);
    const { browseForTurn } = require('../app/lib/on-demand-browser.js');
    const job = { engine: 'codex', executionMode: 'full' };
    const browse = args => browseForTurn({ managedBrowser: manager }, session, job, args, undefined, () => ({ job }));
    const status = await browse({ op: 'snapshot' });
    assert.equal(status.videos[0].muted, true);
    assert.equal(status.videos[0].paused, false);
    assert.equal(status.videos[0].width, 200);
    assert.equal(status.image, undefined);
    const frame = await browse({ op: 'screenshot' });
    process.stderr.write('video frame ' + Buffer.byteLength(frame.image.data, 'base64') + ' bytes, snapshot ' + Buffer.byteLength(JSON.stringify(status)) + ' bytes\n');
    const png = electron.nativeImage.createFromBuffer(Buffer.from(frame.image.data, 'base64'));
    const scaled = png.resize({ width: frame.width, height: frame.height });
    const pixel = scaled.crop({ x: 220, y: 200, width: 1, height: 1 }).toBitmap();
    assert.ok(pixel[1] > 220 && pixel[0] < 35 && pixel[2] < 35, 'expected a visible video frame, got ' + pixel.toString('hex') +
      ' size=' + JSON.stringify(png.getSize()) + ' css=' + frame.width + 'x' + frame.height + ' wc=' + await page.executeJavaScript('JSON.stringify([document.visibilityState,document.querySelector("video").readyState])'));
    // Resize without navigating. The old point is still in bounds, but the
    // bridge must not dispatch it until the model has seen the new size.
    host.layout({ sessionId: session.id, generation: state.generation, x: 400, y: 80, width: 520, height: 500, visible: true });
    await page.executeJavaScript(`new Promise((resolve, reject) => {
      if (innerWidth === 520) return resolve(true);
      const timer = setTimeout(() => reject(Error("viewport resize not observed")), 4000);
      addEventListener('resize', () => { clearTimeout(timer); resolve(true); }, { once: true });
    })`);
    await assert.rejects(browse({ op: 'clickAt', x: 220, y: 200 }), /视口尺寸已变化/);
    assert.equal(await page.executeJavaScript('document.querySelector("p").textContent'), '真实回环');
    assert.equal((await browse({ op: 'screenshot' })).width, 520);
    await browse({ op: 'clickAt', x: 220, y: 200 });
    assert.equal(await page.executeJavaScript('document.querySelector("p").textContent'), 'video clicked');
    host.layout({ sessionId: session.id, generation: state.generation, visible: false });
    assert.ok(!win.contentView.children.some(view => view.webContents === page));
    await page.executeJavaScript('document.body.style.background="#0000ff"');
    const detached = await browse({ op: 'screenshot' });
    const background = electron.nativeImage.createFromBuffer(Buffer.from(detached.image.data, 'base64'))
      .resize({ width: detached.width, height: detached.height })
      .crop({ x: 50, y: 400, width: 1, height: 1 }).toBitmap();
    assert.ok(background[0] > 220 && background[1] < 35 && background[2] < 35, 'detached guest must repaint');
    await manager.action(session.id, { op: 'stopAI' });
    await assert.rejects(browse({ op: 'screenshot' }), /已停止/);
    await assert.rejects(ai('click', { selector: '#go' }), /已停止/);
    assert.equal(page.isDestroyed(), false);
  } finally {
    try { await manager.close(); }
    finally {
      await host.dispose();
      server.closeAllConnections();
      server.close();
    }
  }
}

async function exercise(electron, url, phase) {
  const { app, BrowserWindow, webContents } = electron;
  const { createBrowserViews } = require('../desktop/browser-views.cjs');
  const { makeDriver } = require('../desktop/browser-driver.cjs');
  await app.whenReady();
  const host = process.env.MH_TEST_SHELL;
  const win = new BrowserWindow({ show: false, width: 1100, height: 760,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true,
      preload: path.resolve(__dirname, '../desktop/preload.cjs') } });
  const actions = [];
  const views = createBrowserViews({ electron, win, serverOrigin: host, makeDriver,
    onState(state) { if (state.action) actions.push(state.action); } });
  const a = { sessionId: 'lane-a', generation: 'gen-a', profile: 'test-member-a', privateMode: false };
  const b = { sessionId: 'lane-b', generation: 'gen-b', profile: 'test-member-b', privateMode: false };
  const run = (view, op, args = {}, actor = 'user') => {
    process.stderr.write(view.sessionId + ' ' + actor + ' ' + op + '\n');
    return views.run({ ...view, actor, op, args });
  };
  const layout = (view, visible) => views.layout({ sessionId: view.sessionId, generation: view.generation,
    x: 440, y: 60, width: 600, height: 570, visible });
  async function open(view, suffix) {
    const target = url + suffix;
    await run(view, 'navigate', { url: target });
    await layout(view, true);
    const contents = webContents.getAllWebContents().find(w => w.getURL() === target);
    assert.ok(contents, 'the actual WebContents must be mounted on the right');
    assert.ok(win.contentView.children.some(child => child.webContents === contents && child.getBounds().width > 0));
    assert.equal(await contents.executeJavaScript('typeof require + ":" + typeof window.mhDesktop'), 'undefined:undefined');
    return contents;
  }
  const login = contents => contents.executeJavaScript('document.cookie.includes("fixture=signed-in")');
  try {
    await win.loadURL(host);
    assert.equal(await win.webContents.executeJavaScript(
      'typeof mhDesktop.browserLayout + ":" + typeof mhDesktop.onBrowserState'), 'function:function');
    if (phase === 'interact') {
      const connections = [];
      const observe = (_event, wc) => wc.on('did-navigate', (_event, location) => {
        if (location.startsWith(url + 'login-')) connections.push(wc.debugger.isAttached());
      });
      app.on('web-contents-created', observe);
      const landing = await run(a, 'navigate', { url: url + 'login-start' }, 'ai')
        .finally(() => app.off('web-contents-created', observe));
      assert.equal(landing.result.url, url + 'login-ready');
      assert.match(landing.result.text, /Scan here/);
      const guest = webContents.getAllWebContents().find(w => w.getURL() === landing.result.url);
      assert.equal(guest.debugger.isAttached(), false, 'manual login should have no debugger attached');
      assert.deepEqual(connections, [false, false]);
      // Even before the right panel mounts the view, a parked background tab
      // must expose real viewport/screen metrics, a clean ASCII Chrome UA, and
      // non-denied storage-access permission checks.
      const env = await guest.executeJavaScript(`(async () => ({
        ua: navigator.userAgent,
        inner: [innerWidth, innerHeight],
        screen: [screen.width, screen.height],
        storageAccess: (await navigator.permissions.query({ name: 'storage-access' })).state,
        notifications: (await navigator.permissions.query({ name: 'notifications' })).state,
      }))()`);
      assert.match(env.ua, /^[\x20-\x7e]+$/);
      assert.doesNotMatch(env.ua, /Electron\//i);
      assert.ok(env.inner[0] > 0 && env.inner[1] > 0, 'unmounted tab must have non-zero viewport: ' + JSON.stringify(env.inner));
      assert.ok(env.screen[0] > 0 && env.screen[1] > 0, 'unmounted tab must have non-zero screen: ' + JSON.stringify(env.screen));
      assert.notEqual(env.storageAccess, 'denied');
      assert.equal(env.notifications, 'denied');
      // Read-only navigation and snapshot must never inject HUD DOM into the page.
      assert.equal(await guest.executeJavaScript('document.querySelectorAll("[data-mh-ai-hud]").length'), 0);
    }
    const page = await open(a, 'a');
    assert.equal(await login(page), phase === 'restore', 'only this test profile should retain the synthetic login');
    if (phase === 'restore') {
      await run(a, 'reload', {}, 'user');
      assert.equal(page.debugger.isAttached(), false, 'native reload must not attach debugger');
      assert.equal(await login(page), true, 'persisted login cookie must survive native reload');
      await run(a, 'clearProfile');
      assert.equal(await login(await open({ ...a, generation: 'gen-cleared' }, 'cleared')), false);
      await views.dispose();
      return await bridgeRoundTrip(electron, win, url + 'bridge');
    }
    // Set the cookie without manually calling cookies.flushStore() — views.close/dispose must persist it.
    await page.executeJavaScript('document.cookie="fixture=signed-in; Max-Age=3600; Path=/"; true');

    const chat = 'document.activeElement.id + ":" + chat.value + ":" + chat.selectionStart';
    await win.webContents.executeJavaScript('chat.focus(); chat.setSelectionRange(2,2)');
    assert.equal(await win.webContents.executeJavaScript(chat), 'chat:draft:2');
    await run(a, 'type', { selector: '#entry', text: '共同页面' }, 'ai');
    await run(a, 'click', { selector: '#go' }, 'ai');
    assert.ok(actions.some(action => action.op === 'click' && Number.isFinite(action.x) && Number.isFinite(action.y)));
    assert.equal(await page.executeJavaScript('document.querySelector("p").textContent'), '共同页面');
    assert.equal(await win.webContents.executeJavaScript(chat), 'chat:draft:2');
    await run(a, 'stopAI');
    await assert.rejects(run(a, 'click', { selector: '#go' }, 'ai'));
    // Use the real page's DOM to simulate manual input while the agent is stopped.
    await page.executeJavaScript('entry.value="用户已接管"; go.click()');
    assert.equal(await page.executeJavaScript('document.querySelector("p").textContent'), '用户已接管');
    await run(a, 'resumeAI');
    const snapshot = await run(a, 'snapshot', {}, 'ai');
    assert.match(snapshot.result.text, /用户已接管/);
    assert.equal(page.debugger.isAttached(), false);

    await layout(a, false);
    const sibling = await open(b, 'b');
    assert.notEqual(page.session, sibling.session);
    assert.equal(await login(sibling), false);
    const siblingDestroyed = once(sibling, 'destroyed');
    await run(b, 'close');
    await siblingDestroyed;
    assert.equal(sibling.isDestroyed(), true);
    assert.equal(page.isDestroyed(), false);
    await layout(a, true);
    const next = await run(a, 'newTab', { url: url + 'second' });
    assert.equal(next.state.tabs.length, 2);
    const original = next.state.tabs.find(tab => tab.url === url + 'a');
    assert.ok(original);
    await run(a, 'switchTab', { tabId: original.id });
    assert.equal(await page.executeJavaScript('document.querySelector("p").textContent'), '用户已接管');
    await run(a, 'click', { selector: '#popup' }, 'ai');
    const end = Date.now() + 12000;
    while (Date.now() < end && !win.contentView.children.some(view => view.webContents?.getURL() === url + 'popup')) {
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.ok(win.contentView.children.some(view => view.webContents?.getURL() === url + 'popup'));
    assert.equal((await run(a, 'tabs')).state.tabs.length, 3);
    await run(a, 'close');
    const privatePage = await open({ ...a, generation: 'gen-private', privateMode: true }, 'private');
    assert.equal(await login(privatePage), false);
    assert.equal(privatePage.session.isPersistent(), false);
  } finally {
    await views.dispose();
    if (!win.isDestroyed()) win.destroy();
  }
}

if (process.versions.electron && process.env.MH_BROWSER_FIXTURE) {
  const electron = require('electron');
  const { app } = electron;
  const dir = process.env.MH_BROWSER_FIXTURE;
  const phase = process.env.MH_TEST_PHASE;
  app.setPath('userData', dir);
  app.setPath('sessionData', dir);
  app.disableHardwareAcceleration();
  app.on('window-all-closed', () => {});
  const finish = error => {
    fs.writeFileSync(path.join(dir, phase + '.json'), JSON.stringify({ error: error?.stack, version: process.versions.electron }));
    app.exit(error ? 1 : 0);
  };
  exercise(electron, process.env.MH_TEST_ORIGIN, phase).then(() => finish(), finish);
} else {
  const test = require('node:test');
  const { spawn } = require('node:child_process');
  const exe = process.env.MH_ELECTRON_PATH || (process.env.LOCALAPPDATA && [
    path.join(process.env.LOCALAPPDATA, 'Huixin', 'electron-45.7.0', 'electron.exe'),
    path.join(process.env.LOCALAPPDATA, 'MH', 'electron-45.7.0', 'electron.exe'),
    path.join(process.env.LOCALAPPDATA, 'Huixin', 'electron-33.4.11', 'electron.exe'),
    path.join(process.env.LOCALAPPDATA, 'MH', 'electron-33.4.11', 'electron.exe'),
  ].find(p => fs.existsSync(p)));
  test('native Electron panel and agent share one live page, with stop, isolation and restart persistence',
    { timeout: 265000, skip: !exe || !fs.existsSync(exe) ? 'Set MH_ELECTRON_PATH to a local Electron executable' : false },
    async t => {
      const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-native-browser-test-'));
      const shell = http.createServer((_req, res) => {
        res.setHeader('content-type', 'text/html; charset=utf-8');
        res.end('<!doctype html><textarea id="chat">draft</textarea>');
      });
      const loginHits = [], loginUserAgents = [];
      const server = http.createServer((_req, res) => {
        res.setHeader('content-type', 'text/html; charset=utf-8');
        if (_req.url.startsWith('/login-')) {
          loginHits.push(_req.url);
          loginUserAgents.push(_req.headers['user-agent'] || '');
          if (_req.url === '/login-start') return res.end('<script>location.replace("/login-ready")</script>');
          return res.end('<!doctype html><p>Scan here</p>');
        }
        res.end(`<!doctype html><title>Fixture</title><input id="entry">
          <button id="go" onclick="document.querySelector('p').textContent = entry.value">Go</button>
          <a id="popup" target="_blank" href="/popup">Open tab</a><p>start</p>`);
      });
      t.after(async () => {
        shell.closeAllConnections();
        shell.close();
        server.closeAllConnections();
        server.close();
        assert.equal(path.dirname(path.resolve(temp)), path.resolve(os.tmpdir()));
        assert.match(path.basename(temp), /^mh-native-browser-test-/);
        // Chromium helpers may briefly retain file handles on Windows.
        await fs.promises.rm(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
      });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      shell.listen(0, '127.0.0.1');
      await once(shell, 'listening');
      for (const phase of ['interact', 'restore']) {
        const env = { MH_BROWSER_FIXTURE: temp, MH_TEST_PHASE: phase, MH_TEST_ORIGIN: 'http://127.0.0.1:' + server.address().port + '/',
          MH_TEST_SHELL: 'http://127.0.0.1:' + shell.address().port + '/',
          TEMP: temp, TMP: temp, APPDATA: temp, LOCALAPPDATA: temp, ELECTRON_NO_ATTACH_CONSOLE: '1' };
        for (const key of ['SystemRoot', 'WINDIR', 'DISPLAY', 'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR']) {
          if (process.env[key]) env[key] = process.env[key];
        }
        const child = spawn(exe, ['--user-data-dir=' + temp, '--no-first-run', '--no-proxy-server',
          '--disable-background-networking', '--disable-component-update', '--disable-sync', __filename],
        { env, cwd: temp, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true, timeout: 120000 });
        let stderr = '';
        child.stderr.on('data', data => { stderr = (stderr + data).slice(-1800); });
        const [code] = await once(child, 'close');
        const file = path.join(temp, phase + '.json');
        assert.ok(fs.existsSync(file), 'Electron ' + phase + ' exited without a result (' + code + '): ' + stderr);
        const report = JSON.parse(fs.readFileSync(file, 'utf8'));
        assert.equal(code, 0, report.error || stderr);
        const sizes = stderr.match(/video frame \d+ bytes, snapshot \d+ bytes/);
        if (sizes) t.diagnostic(sizes[0]);
        t.diagnostic('Electron ' + report.version + ': ' + phase + ' passed');
      }
      assert.deepEqual(loginHits, ['/login-start', '/login-ready']);
      assert.ok(loginUserAgents.length === 2 && loginUserAgents.every(ua => /^[\x20-\x7e]+$/.test(ua) && /Chrome\//.test(ua) && !/Electron\//i.test(ua)),
        'expected clean ASCII Chrome UA, got ' + JSON.stringify(loginUserAgents));
    });
}
