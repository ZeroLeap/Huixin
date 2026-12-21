'use strict';

const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

// Exercise the actual main process, preload and Chromium fullscreen path with a
// generated video. The copied shell's profile and origin belong only to this test.
if (process.versions.electron && process.env.MH_FULLSCREEN_FIXTURE) {
  const { app } = require('electron');
  const dir = process.env.MH_FULLSCREEN_FIXTURE;
  const report = { version: process.versions.electron, events: [], overlays: [] };
  let finished = false;
  function finish(error) {
    if (finished) return;
    finished = true;
    if (error) report.error = String(error.stack || error);
    fs.writeFileSync(path.join(dir, 'result.json'), JSON.stringify(report));
    app.exit(error ? 1 : 0);
  }
  app.disableHardwareAcceleration();
  app.setPath('sessionData', dir);
  setTimeout(() => finish(new Error('Fullscreen fixture timed out')), 15000);
  app.once('browser-window-created', (_event, win) => {
    win.setSkipTaskbar(true);
    win.setFocusable(false);
    win.setOpacity(0);
    win.setIgnoreMouseEvents(true);
    // Use real display insets. The screenshot launcher normally moves the
    // window off-screen, which changes the Win32 frame metrics on restoration.
    win.setPosition = () => win.center();
    const wc = win.webContents;
    const setOverlay = win.setTitleBarOverlay.bind(win);
    win.setTitleBarOverlay = options => {
      report.overlays.push(options);
      return setOverlay(options);
    };
    for (const event of ['enter-html-full-screen', 'leave-html-full-screen']) {
      wc.on(event, () => report.events.push(event));
    }
    wc.once('did-finish-load', () => {
      // A hidden Electron 33 window may never emit ready-to-show.
      win.showInactive();
      verify(win, wc).then(() => finish(), finish);
    });
  });
  require(path.join(dir, 'desktop', 'main.cjs'));

  async function verify(win, wc) {
    const inspect = async () => {
      await wc.executeJavaScript('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))');
      return wc.executeJavaScript('({ element: document.fullscreenElement?.tagName || null,' +
        ' titleHeight: navigator.windowControlsOverlay?.getTitlebarAreaRect().height,' +
        ' viewport: [innerWidth, innerHeight], video: [clip.offsetLeft, clip.offsetTop, clip.offsetWidth, clip.offsetHeight] })');
    };
    report.stage = 'play and enter video fullscreen';
    await wc.executeJavaScript('const clip = document.querySelector("video");' +
      'const source = document.createElement("canvas"); source.getContext("2d").fillRect(0,0,100,100);' +
      'clip.srcObject = source.captureStream(1); clip.play()', true);
    report.before = await inspect();
    const normalBounds = win.getBounds();
    await wc.executeJavaScript('clip.requestFullscreen()', true);
    report.during = await inspect();
    assert.equal(win.isFullScreen(), true);
    assert.equal(report.during.element, 'VIDEO');
    assert.deepEqual(report.during.video, [0, 0, ...report.during.viewport]);
    report.stage = 'theme change and Escape';
    const count = report.overlays.length;
    const theme = { color: '#101112', symbolColor: '#eeeeee', height: 40 };
    await wc.executeJavaScript('mhDesktop.setOverlay(' + JSON.stringify(theme) + '); mhDesktop.getPrefs()');
    report.changes = report.overlays.length - count;
    const left = once(wc, 'leave-html-full-screen');
    // Electron 33 can notify the main process before Chromium updates the DOM.
    await wc.executeJavaScript('window.exited = new Promise(resolve => document.addEventListener(' +
      '"fullscreenchange", () => resolve(), {once:true})); void 0');
    wc.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
    wc.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
    await Promise.all([left, wc.executeJavaScript('window.exited')]);
    report.after = await inspect();
    assert.equal(report.after.element, null);
    assert.equal(win.isFullScreen(), false);
    assert.deepEqual(win.getBounds(), normalBounds);
    assert.deepEqual(report.after.viewport, report.before.viewport);
    assert.equal(report.after.titleHeight, theme.height);
    assert.deepEqual(report.events, ['enter-html-full-screen', 'leave-html-full-screen']);
    assert.equal(report.changes, 0);
    assert.deepEqual(report.overlays.at(-1), theme);

    // Exercise the shell's F11 command separately from the DOM fullscreen API.
    report.stage = 'nested window fullscreen';
    const toggleWindow = () => wc.executeJavaScript('mhDesktop.cmd("fullscreen"); mhDesktop.getPrefs()');
    await toggleWindow();
    assert.equal(win.isFullScreen(), true);
    await wc.executeJavaScript('clip.requestFullscreen()', true);
    assert.equal((await inspect()).element, 'VIDEO');
    await wc.executeJavaScript('document.exitFullscreen()');
    assert.equal((await inspect()).element, null);
    assert.equal(win.isFullScreen(), true, 'leaving video must preserve F11');
    await toggleWindow();
    assert.equal(win.isFullScreen(), false);
    assert.deepEqual(win.getBounds(), normalBounds);
    report.stage = 'reload while fullscreen';
    await wc.executeJavaScript('clip.requestFullscreen()', true);
    assert.equal((await inspect()).element, 'VIDEO');
    const loaded = once(wc, 'did-finish-load');
    wc.reload();
    await loaded;
    await wc.executeJavaScript('mhDesktop.setOverlay({height: 46}); mhDesktop.getPrefs()');
    assert.equal(report.overlays.at(-1).height, 46);
    assert.equal(win.isFullScreen(), false);

    report.stage = 'subframe permission';
    await wc.executeJavaScript('new Promise(resolve => { const frame = document.createElement("iframe"); ' +
      'frame.src="/child"; frame.onload=()=>resolve(); document.body.append(frame) })');
    const peer = wc.mainFrame.frames[0];
    assert.equal(await peer.executeJavaScript('document.fullscreenEnabled'), false);
    assert.equal(await peer.executeJavaScript('document.querySelector("video").requestFullscreen().then(() => true, () => false)', true), false);
    assert.equal(win.isFullScreen(), false);
    report.stage = 'main frame after denied subframe';
    await wc.executeJavaScript('document.querySelector("video").requestFullscreen()', true);
    assert.equal(win.isFullScreen(), true);
    await wc.executeJavaScript('document.exitFullscreen()');
    assert.equal(win.isFullScreen(), false);
    report.stage = 'done';
  }
} else {
  const test = require('node:test');
  const { spawn } = require('node:child_process');
  const exe = process.env.MH_ELECTRON_PATH || (process.env.LOCALAPPDATA && [
    'Huixin/electron-45.7.0', 'MH/electron-45.7.0', 'Huixin/electron-33.4.11', 'MH/electron-33.4.11',
  ].map(p => path.join(process.env.LOCALAPPDATA, p, 'electron.exe')).find(p => fs.existsSync(p)));
  test('Electron video enters fullscreen and restores the latest title bar on exit', {
    skip: process.platform !== 'win32' ? 'Windows title bar overlay' :
      !exe || !fs.existsSync(exe) ? 'Set MH_ELECTRON_PATH to a local Electron executable' : false,
    timeout: 35000,
  }, async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-video-fullscreen-'));
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<!doctype html><video controls muted></video>');
    });
    t.after(async () => {
      server.closeAllConnections();
      server.close();
      assert.equal(path.dirname(path.resolve(dir)), path.resolve(os.tmpdir()));
      assert.match(path.basename(dir), /^mh-video-fullscreen-/);
      await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    fs.mkdirSync(path.join(dir, 'desktop'));
    fs.mkdirSync(path.join(dir, '.mh-local-app', 'desktop-shot-profile'), { recursive: true });
    for (const file of ['main.cjs', 'preload.cjs']) {
      fs.copyFileSync(path.join(__dirname, '..', 'desktop', file), path.join(dir, 'desktop', file));
    }
    const env = { MH_FULLSCREEN_FIXTURE: dir, TEMP: dir, TMP: dir, APPDATA: dir, LOCALAPPDATA: dir, ELECTRON_NO_ATTACH_CONSOLE: '1' };
    for (const key of ['SystemRoot', 'WINDIR', 'DISPLAY', 'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR']) {
      if (process.env[key]) env[key] = process.env[key];
    }
    const child = spawn(exe, ['--user-data-dir=' + dir, '--no-first-run', '--no-proxy-server',
      '--disable-background-networking', '--disable-component-update', '--disable-sync', __filename,
      '--url=http://127.0.0.1:' + server.address().port + '/', '--shot=' + path.join(dir, 'unused.png'), '--wait=60000'],
    { cwd: dir, env, windowsHide: true, timeout: 25000, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-1500); });
    const [code] = await once(child, 'close');
    const file = path.join(dir, 'result.json');
    assert.ok(fs.existsSync(file), 'Electron exited without a result (' + code + '): ' + stderr);
    const report = JSON.parse(fs.readFileSync(file, 'utf8'));
    t.diagnostic(code === 0 ? 'Electron ' + report.version + ' video ' + report.during.viewport.join('x') +
      ', restored ' + report.after.viewport.join('x') + ', title bar ' + report.after.titleHeight + 'px' : JSON.stringify(report));
    assert.equal(code, 0, report.error || stderr);
  });
}
