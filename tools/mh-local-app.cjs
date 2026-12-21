'use strict';
// Persistent user application. No prompts, fixture adapters, auth-file harvesting,
// or automatic provider requests. Engine execution begins on a user's send action.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const workspace = path.resolve(__dirname, '..');
// A checkout must load only its own backend, never an adjacent project.
const backend = workspace;
const applicationRoot = path.join(workspace, '.mh-local-app');
const dataDir = path.join(applicationRoot, 'data');
const instanceFile = path.join(applicationRoot, 'instance.json');
const huixinEntry = path.join(__dirname, 'huixin-local-app.cjs');
const viaHuixin = require.main?.filename === huixinEntry;
const port = 8809;
const waitPidArg = process.argv.find(arg => arg.startsWith('--wait-pid='));
const waitPid = waitPidArg ? Number(waitPidArg.slice('--wait-pid='.length)) : null;
let relay, server, appUpdater, closing, restarting;

async function listenWithRetry(httpServer, listenPort, host, allowRetry) {
  const attempts = allowRetry ? 80 : 1;
  for (let i = 0; i < attempts; i++) {
    try {
      await new Promise((resolve, reject) => {
        const onError = (err) => { httpServer.off('listening', onListen); reject(err); };
        const onListen = () => { httpServer.off('error', onError); resolve(); };
        httpServer.once('error', onError);
        httpServer.once('listening', onListen);
        httpServer.listen(listenPort, host);
      });
      return;
    } catch (err) {
      if (err && err.code === 'EADDRINUSE' && i + 1 < attempts) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        continue;
      }
      throw err;
    }
  }
}

async function main() {
  const { createAppUpdateTracker, waitForPidExit, cleanRestartEnv } = require(path.join(backend, 'app/lib/app-updater'));
  if (Number.isInteger(waitPid) && waitPid > 0 && waitPid !== process.pid) {
    const exited = await waitForPidExit(waitPid, { timeoutMs: 90000, pollMs: 50 });
    if (!exited) throw Object.assign(new Error('MH_PREVIOUS_PROCESS_STILL_ALIVE'), { code: 'EADDRINUSE' });
  }
  const { createRelay } = require(path.join(backend, 'app/lib/relay'));
  const { createAppServer } = require(path.join(backend, 'app/lib/http'));
  fs.mkdirSync(applicationRoot, { recursive: true });
  const fresh = !fs.existsSync(path.join(dataDir, 'state.json')) && !fs.existsSync(path.join(dataDir, 'state.json.last-good'));
  const instanceId = crypto.randomUUID();
  relay = createRelay({ dataDir, usePersonalResourceDefaults: true, noModelCalls: false, deferPersistenceUntilReady: true,
    piRuntimePath: path.join(workspace, 'runtime/pi/node_modules/@earendil-works/pi-coding-agent/dist/index.js'),
    harnessOptions: { readLocalAuth: false },
    engineOptions: { resolverOptions: { readLoginStatus: false } },
  });
  const triggerFullRestart = () => {
    if (restarting || closing) throw Object.assign(new Error('MH_RESTART_BUSY'), { code: 'MH_RESTART_BUSY' });
    restarting = true;
    let child, outFd = null, errFd = null;
    try {
      fs.mkdirSync(applicationRoot, { recursive: true });
      outFd = fs.openSync(path.join(applicationRoot, 'server.log'), 'a');
      errFd = fs.openSync(path.join(applicationRoot, 'server.err.log'), 'a');
      child = spawn(process.execPath, [viaHuixin ? huixinEntry : __filename, `--wait-pid=${process.pid}`], {
        cwd: workspace,
        detached: true,
        windowsHide: true,
        stdio: ['ignore', outFd, errFd],
        env: cleanRestartEnv(process.env),
      });
    } catch (error) {
      restarting = false;
      throw error;
    } finally {
      if (outFd != null) try { fs.closeSync(outFd); } catch {}
      if (errFd != null) try { fs.closeSync(errFd); } catch {}
    }
    // spawn() can return a ChildProcess and report failure on the next tick.
    // Keep the current server and writer alive until the OS accepts its successor.
    return new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('spawn', resolve);
    }).then(() => {
      child.unref();
      shutdown({ exitWhenDone: true }).finally(() => process.exit(process.exitCode || 0));
    }).catch(error => {
      restarting = false;
      throw error;
    });
  };
  const triggerFullShutdown = () => {
    if (restarting || closing) throw Object.assign(new Error('MH_RESTART_BUSY'), { code: 'MH_RESTART_BUSY' });
    return shutdown({ exitWhenDone: true }).finally(() => process.exit(process.exitCode || 0));
  };
  let desktopRelaunchActive = false;
  const resolveElectronRuntime = () => {
    const localAppData = process.env.LOCALAPPDATA || '';
    if (!localAppData) return null;
    for (const rel of [
      'Huixin/electron-45.7.0/electron.exe',
      'MH/electron-45.7.0/electron.exe',
      'Huixin/electron-33.4.11/electron.exe',
      'MH/electron-33.4.11/electron.exe',
    ]) {
      const candidate = path.join(localAppData, rel);
      if (fs.existsSync(candidate)) return candidate;
    }
    return null;
  };
  const triggerRelaunchDesktop = () => {
    const electronExe = resolveElectronRuntime();
    const desktopDir = path.join(workspace, 'desktop');
    if (!electronExe || !fs.existsSync(path.join(desktopDir, 'main.cjs'))) {
      const err = new Error('未找到本机 Electron 运行时或最新桌面壳入口，请通过「打开彗心.cmd」启动');
      err.statusCode = 501;
      err.code = 'ELECTRON_RUNTIME_MISSING';
      throw err;
    }
    if (desktopRelaunchActive) return { scheduled: true };
    desktopRelaunchActive = true;
    const desktopEnv = cleanRestartEnv(process.env);
    for (const key of Object.keys(desktopEnv)) {
      if (['ELECTRON_RUN_AS_NODE', 'ELECTRON_NO_ATTACH_CONSOLE', 'NODE_OPTIONS', 'NODE_PATH'].includes(key.toUpperCase())) {
        delete desktopEnv[key];
      }
    }
    const maxAttempts = 10;
    const attemptSpawn = (attempt) => {
      if (closing || restarting) { desktopRelaunchActive = false; return; }
      const startedAt = Date.now();
      let child;
      try {
        child = spawn(electronExe, [desktopDir, `--url=http://127.0.0.1:${port}/`], {
          cwd: workspace,
          detached: true,
          stdio: 'ignore',
          env: desktopEnv,
        });
      } catch (_) {
        desktopRelaunchActive = false;
        return;
      }
      let settled = false;
      const done = () => { if (!settled) { settled = true; desktopRelaunchActive = false; } };
      // If the new Electron shell stays alive past 1.8s, it acquired the single-instance lock cleanly.
      const keepAliveTimer = setTimeout(() => {
        done();
        try { child.unref(); } catch {}
      }, 1800);
      if (typeof keepAliveTimer.unref === 'function') keepAliveTimer.unref();
      child.once('exit', (code) => {
        clearTimeout(keepAliveTimer);
        if (settled) return;
        // Quick clean exit means the previous frozen Huixin.exe has not finished releasing its single-instance lock yet.
        if (code === 0 && Date.now() - startedAt < 1800 && attempt + 1 < maxAttempts && !closing && !restarting) {
          const retry = setTimeout(() => attemptSpawn(attempt + 1), 450);
          if (typeof retry.unref === 'function') retry.unref();
          return;
        }
        done();
      });
      child.once('error', () => { clearTimeout(keepAliveTimer); done(); });
    };
    const first = setTimeout(() => attemptSpawn(0), 450);
    if (typeof first.unref === 'function') first.unref();
    return { scheduled: true };
  };
  appUpdater = createAppUpdateTracker({
    workspaceRoot: workspace,
    bootId: instanceId,
    onRestart: triggerFullRestart,
    onShutdown: triggerFullShutdown,
    onRelaunchDesktop: triggerRelaunchDesktop,
  });
  // New app opens on the API engine without starting a CLI for model inspection.
  // Existing user preferences are left untouched on subsequent launches.
  server = createAppServer({ relay, publicDir: path.join(workspace, 'v05'), port, noModelCalls: false, appUpdater });
  await listenWithRetry(server, port, '127.0.0.1', Boolean(waitPid));
  relay.activatePersistence();
  if (fresh) relay.patchSettings({ defaultEngine: 'pi' });
  fs.writeFileSync(instanceFile, JSON.stringify({ application: 'mh-local-app', instanceId,
    pid: process.pid, port, startedAt: new Date().toISOString(), workspace, backend, dataDir,
    url: `http://127.0.0.1:${port}/`, noModelCalls: false, authDiscovery: 'unknown-without-reading-login-files' }, null, 2));
  // Only the activated writer may stage a signal-driven restart. HTTP restart
  // and shutdown already own their recovery decision, including an opt-out.
  const onSignal = () => {
    if (closing) return closing;
    if (restarting || relay.appExitScheduled) return;
    return shutdown({ resumeAfterRestart: true });
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  if (process.platform === 'win32') {
    process.on('SIGHUP', onSignal);
    process.on('SIGBREAK', onSignal);
  }
  process.stdout.write(`Huixin ready http://127.0.0.1:${port}/\n`);
}
async function shutdown(options = {}) {
  if (closing) return closing;
  closing = (async () => {
    let failed = false;
    try { appUpdater?.close(); } catch { failed = true; }
    const remoteClose = (async () => {
      try { await server?.closeRemoteControl(); } catch { failed = true; }
    })();
    if (options.discardWrites && relay) {
      try { relay.store.discardPendingWrites(); } catch { failed = true; }
    }
    const resumeAfterRestart = options.resumeAfterRestart === true && !options.discardWrites;
    try { await relay?.close({ discardWrites: options.discardWrites === true, resumeAfterRestart }); } catch { failed = true; }
    await remoteClose;
    // Never kill the writer while it verifies CLI exits or commits task
    // recovery. Bound the HTTP drain only after relay teardown has settled.
    if (server) {
      const timeout = options.exitWhenDone && setTimeout(() => {
        process.stderr.write('MH_HTTP_CLOSE_TIMEOUT\n');
        process.exit(1);
      }, 10000);
      timeout?.unref?.();
      try {
        server.closeAllConnections();
        if (server.listening) await new Promise(resolve => server.close(error => { if (error) failed = true; resolve(); }));
      } catch { failed = true; }
      finally { if (timeout) clearTimeout(timeout); }
    }
    try {
      if (fs.existsSync(instanceFile)) {
        const saved = JSON.parse(fs.readFileSync(instanceFile, 'utf8'));
        if (saved && saved.pid === process.pid) fs.unlinkSync(instanceFile);
      }
    } catch {}
    process.exitCode = failed ? 1 : 0;
    if (failed) process.stderr.write('MH_RESOURCE_CLEANUP_UNCONFIRMED\n');
  })();
  return closing;
}
main().catch(async error => {
  process.stderr.write(error.code === 'EADDRINUSE' ? 'MH_PORT_8809_IN_USE\n' : 'MH_START_FAILED\n');
  await shutdown({ discardWrites: true }); process.exitCode = 1;
});
