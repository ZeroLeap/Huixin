'use strict';
// Exercise only the explicitly built desktop, with no access to the developer's
// profile paths, model configuration, normal ports or engine environment.
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');

async function smoke(app) {
  const exe = fs.realpathSync.native(app);
  const windows = process.platform === 'win32';
  assert.equal(path.basename(exe), windows ? 'Huixin.exe' : 'Huixin');
  const work = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'huixin-smoke-')));
  const data = path.join(work, 'profile');
  const root = path.join(path.dirname(exe), windows ? 'resources/app' : '../Resources/app');
  const node = path.join(root, windows ? 'runtime/node.exe' : 'runtime/node');
  const { existingHost, verifyIdentity, fetchHostAuth } = require(path.join(root, 'desktop/packaged-host.cjs'));
  const picture = path.join(work, 'start.png');
  const env = {
    HOME: work, USERPROFILE: work, APPDATA: path.join(work, 'roaming'),
    LOCALAPPDATA: path.join(work, 'local'), TMPDIR: work, TEMP: work, TMP: work,
    CODEX_HOME: path.join(work, 'codex'), CLAUDE_CONFIG_DIR: path.join(work, 'claude'),
    XDG_CONFIG_HOME: path.join(work, 'config'), XDG_CACHE_HOME: path.join(work, 'cache'),
    PATH: windows ? path.join(process.env.SystemRoot, 'System32') : '/usr/bin:/bin:/usr/sbin:/sbin',
  };
  if (windows) for (const key of ['SystemRoot', 'WINDIR', 'ComSpec', 'SystemDrive', 'PATHEXT']) env[key] = process.env[key];
  for (const dir of [env.APPDATA, env.LOCALAPPDATA, data]) fs.mkdirSync(dir, { recursive: true });
  const options = { cwd: work, env, windowsHide: true, stdio: 'ignore' };
  const child = spawn(exe, ['--data-root=' + data, '--user-data-dir=' + path.join(data, 'desktop-shot-profile'),
    '--disable-background-networking', '--disable-sync', '--disable-component-update',
    '--shot=' + picture, '--wait=2600'], options);
  const result = new Promise((resolve, reject) => {
    child.once('exit', (code, signal) => resolve({ code, signal }));
    child.once('error', reject);
  });
  const record = path.join(data, 'standalone-instance.json');
  const deadline = Date.now() + 45000;
  let cachedAuth = null;
  try {
    while (!fs.existsSync(record) && child.exitCode == null && Date.now() < deadline) await delay(150);
    assert.ok(fs.existsSync(record), 'No local backend in isolated profile: ' + work);
    const id = await existingHost(data, 3000);
    assert.ok(![8809, 8787].includes(id.port));
    const origin = 'http://127.0.0.1:' + id.port;
    const unauthHealth = await fetch(origin + '/api/health', { signal: AbortSignal.timeout(5000) });
    assert.equal(unauthHealth.status, 401, 'Unauthenticated /api/health must be rejected');
    cachedAuth = await fetchHostAuth(id);
    assert.ok(cachedAuth && typeof cachedAuth.authToken === 'string' && cachedAuth.authToken.length >= 32, 'Missing host authToken');
    const authHeaders = { 'X-Huixin-Token': cachedAuth.authToken };
    const get = async (route, headers) => {
      const r = await fetch(origin + route, { headers, signal: AbortSignal.timeout(5000) });
      assert.equal(r.status, 200, route);
      return r;
    };
    assert.match(await (await get('/')).text(), /彗心/);
    const plugins = await (await get('/api/extensions', authHeaders)).json();
    assert.deepEqual(plugins.extensions, []);
    for (const file of ['js/group-address.js', 'js/desktop.js', 'js/extensions-ui.js', 'assets/swarm-mark.png']) await get('/' + file);
    assert.equal((await (await get('/api/health', authHeaders)).json()).appUpdate.canForceShutdown, false);
    const completed = await Promise.race([result, delay(45000, { code: 'timeout' }, { ref: false })]);
    assert.equal(completed.code, 0, 'Desktop exit: ' + JSON.stringify(completed));
    assert.ok(fs.statSync(picture).size > 10000, 'No usable window capture');
    await verifyIdentity(id);
    console.log('Window captured, persistent host verified, no plugins:', picture);
    const piEntry = path.join(root, 'runtime/pi/node_modules/@earendil-works/pi-coding-agent/dist/index.js');
    const check = spawn(node, ['--input-type=module', '-e', 'await import(process.argv[1])', require('node:url').pathToFileURL(piEntry).href], { ...options, timeout: 30000 });
    const code = await new Promise((resolve, reject) => { check.once('error', reject); check.once('exit', resolve); });
    assert.equal(code, 0, 'Cannot import bundled Pi SDK');
  } finally {
    if (child.exitCode === null && child.pid) child.kill();
    if (fs.existsSync(record)) {
      const hostId = await existingHost(data, 3000);
      assert.ok(![8809, 8787].includes(hostId.port));
      const auth = cachedAuth?.authToken ? cachedAuth : await fetchHostAuth(hostId);
      const origin = 'http://127.0.0.1:' + hostId.port;
      const response = await fetch(origin + '/api/app/shutdown', { method: 'POST', headers: {
        'Content-Type': 'application/json', Origin: origin, 'Sec-Fetch-Site': 'same-origin',
        ...(auth?.authToken ? { 'X-Huixin-Token': auth.authToken } : {}),
      }, body: '{"force":false}', signal: AbortSignal.timeout(5000) });
      assert.equal(response.status, 202);
      for (let i = 0; i < 80 && fs.existsSync(record); ++i) await delay(125);
      assert.equal(fs.existsSync(record), false, 'Host did not release the isolated profile');
    }
  }
  console.log('Bundled Node and Pi loaded, idle host stopped.');
}
if (require.main === module) smoke(process.argv[2]).catch(e => { console.error(e); process.exitCode = 1; });
