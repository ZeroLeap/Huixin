'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { fork } = require('node:child_process');
const { externalDataRoot, isMacBundleContents, validIdentity, verifyIdentity } = require('./packaged-host.cjs');

function argument(argv, name) { return argv.find(item => item.startsWith(`--${name}=`))?.slice(name.length + 3); }
function localUrl(value) {
  if (typeof value !== 'string' || !/^http:\/\/127\.0\.0\.1(?::[0-9]{1,5})?\/?$/.test(value)) throw new Error('MH_LOOPBACK_ORIGIN_REQUIRED');
  const url = new URL(value);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.port === '0' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error('MH_LOOPBACK_ORIGIN_REQUIRED');
  return url.href;
}
// Inspect only directory entries. Never copy, open or merge either state file.
function defaultDataRoot(localAppData, allowLegacy) {
  if (!path.isAbsolute(localAppData)) throw new Error('MH_ABSOLUTE_DATA_ROOT_REQUIRED');
  function inspect(brand) {
    const base = path.join(localAppData, brand);
    const root = path.join(base, 'standalone');
    const data = path.join(root, 'data');
    for (const dir of [base, root, data]) {
      const entry = fs.lstatSync(dir, { throwIfNoEntry: false });
      if (!entry) return { root, exists: dir === data, initialized: false };
      if (entry.isSymbolicLink() || !entry.isDirectory()) throw new Error('HUIXIN_UNSAFE_DEFAULT_DATA_DIRECTORY');
    }
    // store.js recovers from .last-good if interrupted between the two snapshot renames.
    const snapshots = ['state.json', 'state.json.last-good'].map(name =>
      fs.lstatSync(path.join(data, name), { throwIfNoEntry: false }));
    if (snapshots.some(entry => entry && !entry.isFile())) throw new Error('HUIXIN_UNSAFE_DEFAULT_DATA_DIRECTORY');
    return { root, exists: true, initialized: snapshots.some(Boolean) };
  }
  const current = inspect('Huixin');
  if (current.initialized || !allowLegacy) return current.root;
  const legacy = inspect('MH');
  return legacy.initialized || (!current.exists && legacy.exists) ? legacy.root : current.root;
}
function appDataDirectory(platform = process.platform, home = os.homedir(), env = process.env) {
  if (platform === 'darwin') return path.posix.join(home, 'Library/Application Support');
  return env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
}
function readConfiguredDataRoot(localAppData) {
  if (typeof localAppData !== 'string' || !path.isAbsolute(localAppData)) return null;
  const huixinDir = path.join(localAppData, 'Huixin');
  const configPath = path.join(huixinDir, 'storage-config.json');
  try {
    const dirInfo = fs.lstatSync(huixinDir, { throwIfNoEntry: false });
    if (!dirInfo || dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) return null;
    const fileInfo = fs.lstatSync(configPath, { throwIfNoEntry: false });
    if (!fileInfo || fileInfo.isSymbolicLink() || !fileInfo.isFile() || fileInfo.size > 65536) return null;
    const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    if (parsed.version !== 1 || typeof parsed.dataRoot !== 'string') return null;
    const candidate = parsed.dataRoot.trim();
    if (!candidate || /[\x00-\x1f]/.test(candidate) || !path.isAbsolute(candidate)) return null;
    const resolved = path.resolve(candidate);
    const parsedRoot = path.parse(resolved).root.replace(/[\\/]+$/, '').toLowerCase();
    if (resolved.replace(/[\\/]+$/, '').toLowerCase() === parsedRoot) return null;
    return resolved;
  } catch (_) {
    return null;
  }
}
function resolveDataRoot(argv, appRoot, localAppData = appDataDirectory(), env = process.env) {
  const supplied = argument(argv, 'data-root');
  // Only Windows shipped an MH profile. Do not adopt an unrelated Mac app's data.
  const allowLegacy = !isMacBundleContents(path.resolve(appRoot, '../..'));
  if (supplied !== undefined) return externalDataRoot(appRoot, supplied);
  const envRoot = typeof env?.HUIXIN_DATA_ROOT === 'string' && env.HUIXIN_DATA_ROOT.trim()
    ? env.HUIXIN_DATA_ROOT.trim()
    : null;
  if (envRoot) return externalDataRoot(appRoot, envRoot);
  const configured = readConfiguredDataRoot(localAppData);
  if (configured) {
    try {
      return externalDataRoot(appRoot, configured);
    } catch (_) {
      // Corrupt or unsafe storage-config.json falls back cleanly to the default location.
    }
  }
  return externalDataRoot(appRoot, defaultDataRoot(localAppData, allowLegacy));
}
function parseSemverTag(name) {
  const match = String(name || '').match(/^v?(\d+)\.(\d+)\.(\d+)$/);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}
function compareSemverDesc(a, b) {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return b[i] - a[i];
  }
  return 0;
}
function isSafePosixDir(dir) {
  return typeof dir === 'string' && dir.length > 0 && path.posix.isAbsolute(dir) && !dir.includes(':') && !/[\r\n\0]/.test(dir);
}
function discoverLatestNvmBin(home, options = {}) {
  const readdirSync = options.readdirSync || fs.readdirSync;
  const statSync = options.statSync || fs.statSync;
  const nvmDir = isSafePosixDir(options.nvmDir) ? options.nvmDir : (isSafePosixDir(home) ? path.posix.join(home, '.nvm') : '');
  if (!nvmDir) return null;
  const versionsRoot = path.posix.join(nvmDir, 'versions/node');
  try {
    const entries = readdirSync(versionsRoot);
    const candidates = [];
    for (const entry of Array.isArray(entries) ? entries : []) {
      const name = typeof entry === 'string' ? entry : entry && entry.name;
      const parsed = parseSemverTag(name);
      if (parsed) candidates.push({ name, parsed });
    }
    candidates.sort((a, b) => compareSemverDesc(a.parsed, b.parsed));
    for (const item of candidates) {
      const binDir = path.posix.join(versionsRoot, item.name, 'bin');
      try {
        const info = statSync(binDir);
        if (!info || (typeof info.isDirectory === 'function' && !info.isDirectory())) continue;
        return binDir;
      } catch (_) {}
    }
  } catch (_) {}
  const currentBin = path.posix.join(nvmDir, 'current/bin');
  try {
    const info = statSync(currentBin);
    if (info && (typeof info.isDirectory !== 'function' || info.isDirectory())) return currentBin;
  } catch (_) {}
  return null;
}
function buildDarwinLaunchPath(appRoot, source = process.env, options = {}) {
  const runtime = path.posix.join(appRoot, 'runtime');
  const home = isSafePosixDir(source.HOME) ? source.HOME : '';
  const latestNvmBin = home ? discoverLatestNvmBin(home, { ...options, nvmDir: source.NVM_DIR }) : null;
  const userBins = home ? [
    path.posix.join(home, '.local/bin'),
    path.posix.join(home, '.npm-global/bin'),
    path.posix.join(home, '.volta/bin'),
    path.posix.join(home, '.fnm/current/bin'),
    ...(latestNvmBin ? [latestNvmBin] : []),
    path.posix.join(home, '.bun/bin'),
    path.posix.join(home, '.cargo/bin'),
    path.posix.join(home, 'Library/pnpm'),
    path.posix.join(home, '.asdf/shims'),
    path.posix.join(home, '.local/share/mise/shims'),
    path.posix.join(home, '.grok/bin'),
    path.posix.join(home, '.kimi-code/bin'),
  ] : [];
  // Finder does not run shell startup files. Preserve the order of inherited
  // absolute paths, then provide common macOS CLI locations and our bundled Node.
  const paths = [
    ...(source.PATH || '').split(':'),
    '/usr/bin', '/bin', '/usr/sbin', '/sbin',
    '/opt/homebrew/bin', '/opt/homebrew/sbin', '/usr/local/bin',
    ...userBins,
    runtime,
  ];
  return [...new Set(paths.filter(isSafePosixDir))].join(':');
}
function hostRuntime(appRoot, platform = process.platform, source = process.env, options = {}) {
  // Electron/Node bootstrap options must not change the bundled Node host.
  const env = Object.fromEntries(Object.entries(source).filter(([key]) =>
    !['NODE_OPTIONS', 'NODE_PATH', 'ELECTRON_RUN_AS_NODE'].includes(key.toUpperCase())));
  if (platform === 'darwin') {
    const runtime = path.posix.join(appRoot, 'runtime');
    env.PATH = buildDarwinLaunchPath(appRoot, env, options);
    return { execPath: path.posix.join(runtime, 'node'), env };
  }
  return { execPath: path.join(appRoot, 'runtime/node.exe'), env };
}
async function launchHost({ appRoot, dataRoot, timeoutMs = 25000, hostPath, nodePath }) {
  return new Promise((resolve, reject) => {
    const { execPath, env } = hostRuntime(appRoot);
    const output = fs.openSync(path.join(dataRoot, 'standalone-host.log'), 'a');
    let child;
    try {
      child = fork(hostPath || path.join(appRoot, 'desktop/packaged-host.cjs'), [`--data-root=${dataRoot}`], {
        execPath: nodePath || execPath, env, cwd: dataRoot,
        detached: true, windowsHide: true, execArgv: [], stdio: ['ignore', output, output, 'ipc'],
      });
    } finally { fs.closeSync(output); }
    let settled = false, messageReceived = false;
    const finish = (error, identity) => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      if (child.connected) child.disconnect();
      child.unref();
      // A timeout never authorizes killing a backend that may own live tasks.
      error ? reject(error) : resolve(identity);
    };
    const timer = setTimeout(() => finish(new Error('MH_STANDALONE_START_TIMEOUT')), timeoutMs);
    child.once('error', error => finish(error));
    child.once('exit', () => { if (!settled && !messageReceived) finish(new Error('MH_STANDALONE_EXITED_BEFORE_READY')); });
    child.once('message', async message => {
      messageReceived = true;
      try {
        if (!validIdentity(message)) throw new Error('MH_STANDALONE_START_FAILED');
        finish(null, await verifyIdentity(message));
      } catch (error) { finish(error); }
    });
  });
}
function maybeSyncPendingRelocation(dataRoot, appRoot, localAppData = appDataDirectory()) {
  try {
    const candidates = [
      path.join(appRoot, 'backend/app/lib/storage-manager.js'),
      path.join(appRoot, 'app/lib/storage-manager.js'),
    ];
    const modPath = candidates.find(p => fs.existsSync(p));
    if (!modPath) return { synced: false, reason: 'module_unavailable' };
    const { syncPendingRelocation, storageConfigPath } = require(modPath);
    if (typeof syncPendingRelocation !== 'function') return { synced: false, reason: 'unsupported' };
    return syncPendingRelocation({
      configPath: storageConfigPath(localAppData),
      targetDataRoot: dataRoot,
    });
  } catch (_) {
    return { synced: false, reason: 'sync_error' };
  }
}
async function run() {
  const { app, dialog } = require('electron');
  try {
    const appRoot = path.resolve(__dirname, '..');
    const connect = argument(process.argv, 'connect');
    // Validate before creating data directories or starting another process.
    const explicitUrl = connect === undefined ? null : localUrl(connect);
    const dataRoot = resolveDataRoot(process.argv, appRoot);
    if (!explicitUrl && !argument(process.argv, 'shot')) {
      maybeSyncPendingRelocation(dataRoot, appRoot);
    }
    app.setPath('userData', path.join(dataRoot, argument(process.argv, 'shot') ? 'desktop-shot-profile' : 'desktop-profile'));
    process.argv = process.argv.filter(item => !item.startsWith('--url=') && !item.startsWith('--data-root='));
    process.argv.push(`--data-root=${dataRoot}`);
    if (app.isPackaged && !explicitUrl && !argument(process.argv, 'shot')) {
      // Only the shell holding the single-instance lock starts a host. A second
      // invocation just focuses that shell, including while it is still waiting.
      const shell = require('./main.cjs');
      if (shell.connectHost) await shell.connectHost(launchHost({ appRoot, dataRoot }));
      return;
    }
    const identity = explicitUrl ? null : await launchHost({ appRoot, dataRoot });
    const url = explicitUrl || `http://127.0.0.1:${identity.port}/`;
    process.argv.push(`--url=${url}`);
    require('./main.cjs');
  } catch (error) {
    await app.whenReady();
    const reason = String(error.code || error.message).replace(/^MH_/, 'HUIXIN_');
    dialog.showErrorBox('彗心启动失败', `未能确认本机彗心服务。\n${reason}\n请检查数据目录内 standalone-host.log。`);
    app.quit();
  }
}
module.exports = { argument, localUrl, appDataDirectory, readConfiguredDataRoot, resolveDataRoot, maybeSyncPendingRelocation, hostRuntime, buildDarwinLaunchPath, discoverLatestNvmBin, launchHost };
if (require.main === module) run();
