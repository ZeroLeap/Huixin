'use strict';
// Offline assembly only. No npm, downloads, auth discovery, or backend startup.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const ELECTRON_VERSION = '45.7.0';
const APP_VERSION = require('../package.json').version;
const PACKAGE_IDENTITY = Object.freeze({
  application: 'Huixin', displayName: '彗心', executable: 'Huixin.exe', sourceMark: 'HX-5F9C-27AD-81E6',
});
const ELECTRON_FILES = ['chrome_100_percent.pak', 'chrome_200_percent.pak', 'd3dcompiler_47.dll', 'dxcompiler.dll',
  'electron_wer.dll', 'ffmpeg.dll', 'icudtl.dat', 'LICENSE', 'LICENSES.chromium.html', 'resources.pak',
  'snapshot_blob.bin', 'v8_context_snapshot.bin', 'vk_swiftshader_icd.json', 'vk_swiftshader.dll', 'vulkan-1.dll', 'version'];
const EXCLUDED_DIRECTORIES = new Set(['.git', '.artifacts', '.mh-local-app', '.bin', 'examples', '__tests__', 'test', 'tests', 'fixtures', '__fixtures__']);
const PLUGIN_DIRECTORIES = new Set(['extensions', 'plugins']);
const FORBIDDEN_FILES = new Set(['.env', '.npmrc', 'auth.json', 'credentials.json', 'sessions.json', 'state.json', 'huixin-extensions.json']);
const HASH = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const slash = value => value.split(path.sep).join('/');
const inside = (root, value) => { const rel = path.relative(root, value); return rel === '' || rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel); };
const backendAsset = name => /\.(js|ps1)$/i.test(name) || ['pi-model-reasoning-profiles.json', 'pi-context-catalog.json', 'panel-pty.cs', 'store-snapshot-worker.cjs'].includes(name);
function dateStamp(date = new Date()) { return `${date.getFullYear()}${String(date.getMonth() + 1).padStart(2, '0')}${String(date.getDate()).padStart(2, '0')}`; }

function collectTree(root, accept = () => true, dependencyPrefixes = []) {
  const actualRoot = fs.realpathSync.native(root);
  const files = [];
  function visit(current, relative) {
    const stat = fs.lstatSync(current);
    // Fail closed even for internal links: never follow a junction into local data.
    if (stat.isSymbolicLink() || !inside(actualRoot, fs.realpathSync.native(current))) throw new Error(`MH_LINK_NOT_ALLOWED: ${current}`);
    if (stat.isDirectory()) {
      const directory = path.basename(current).toLowerCase();
      if (EXCLUDED_DIRECTORIES.has(directory)) return;
      // The Pi SDK ships its own extension API inside the locked package.
      // Never enter a user's plugin folders in the application source tree.
      if (PLUGIN_DIRECTORIES.has(directory) && !dependencyPrefixes.some(prefix => slash(relative).startsWith(prefix))) return;
      for (const name of fs.readdirSync(current).sort()) {
        if (!relative && name === '.bin') continue; // npm links on macOS
        visit(path.join(current, name), path.join(relative, name));
      }
    } else if (stat.isFile() && !FORBIDDEN_FILES.has(path.basename(current).toLowerCase()) && !path.basename(current).startsWith('.env.') && !/\.(test|spec)\.[cm]?[jt]sx?$/i.test(current) && accept(slash(relative))) {
      files.push({ source: current, relative });
    }
  }
  visit(root, '');
  return files;
}
function safeFile(root, relative) {
  const actualRoot = fs.realpathSync.native(root);
  const source = path.resolve(root, relative);
  if (!inside(actualRoot, source)) throw new Error('MH_SOURCE_OUTSIDE_WHITELIST');
  // Check every ancestor as realpath alone would allow an internal symlink.
  let current = actualRoot;
  for (const component of path.relative(actualRoot, source).split(path.sep)) {
    current = path.join(current, component);
    if (fs.lstatSync(current).isSymbolicLink()) throw new Error(`MH_LINK_NOT_ALLOWED: ${current}`);
  }
  if (!fs.statSync(source).isFile() || !inside(actualRoot, fs.realpathSync.native(source))) throw new Error('MH_SOURCE_NOT_REGULAR_FILE');
  return source;
}

function huixinResources(workspace) {
  // Electron owns the top-level LICENSE in its distribution.
  return [
    'LICENSE', 'THIRD_PARTY_NOTICES.md',
    'v05/fonts/Geist-OFL.txt', 'v05/fonts/GeistMono-OFL.txt', 'v05/fonts/NotoSansSC-OFL.txt',
    'v05/assets/swarm-mark.png', 'v05/assets/swarm-mark-idle.webp', 'v05/assets/swarm-mark-live.webp',
  ].map(file => ({ source: safeFile(workspace, file), target: `resources/app/${file}` }));
}

function applicationPackage() {
  return { name: 'huixin-desktop', productName: PACKAGE_IDENTITY.displayName, version: APP_VERSION,
    private: true, license: 'SEE LICENSE IN LICENSE', main: 'desktop/packaged-entry.cjs' };
}

// Use the innermost node_modules boundary. An extra nested package does not
// become eligible just because one of its parents is a locked dependency.
function runtimeAsset(name, packages, platform, arch) {
  const full = 'node_modules/' + name;
  const boundary = full.lastIndexOf('/node_modules/');
  const start = boundary < 0 ? 'node_modules/'.length : boundary + '/node_modules/'.length;
  const parts = full.slice(start).split('/');
  const count = parts[0].startsWith('@') ? 2 : 1;
  if (parts.length <= count || !packages.has(full.slice(0, start) + parts.slice(0, count).join('/'))) return false;
  if (/\.(?:map|d\.[cm]?ts)$/i.test(name) || /(^|\/)\.(?:bin|github|npmignore)(\/|$)/.test(name)) return false;
  if (/\.node$/i.test(name)) return name.includes('/prebuilds/' + platform + '-' + arch + '/');
  return true;
}

function planApplication(options = {}) {
  const workspace = fs.realpathSync.native(options.workspace || path.resolve(__dirname, '..'));
  const backend = fs.realpathSync.native(options.backend || workspace);
  const pi = fs.realpathSync.native(options.pi || path.join(workspace, 'runtime/pi'));
  const platform = options.platform || 'win32', arch = options.arch || 'x64';
  if (!['win32-x64', 'darwin-arm64', 'darwin-x64'].includes(platform + '-' + arch)) throw new Error('HUIXIN_INVALID_TARGET');
  const piPackage = JSON.parse(fs.readFileSync(safeFile(pi, 'node_modules/@earendil-works/pi-coding-agent/package.json'), 'utf8'));
  if (piPackage.version !== '1.4.0') throw new Error('MH_PI_VERSION_MISMATCH');
  const installed = JSON.parse(fs.readFileSync(safeFile(pi, 'node_modules/.package-lock.json'), 'utf8'));
  const locked = JSON.parse(fs.readFileSync(safeFile(workspace, 'runtime/pi/package-lock.json'), 'utf8'));
  const packages = new Set();
  for (const [key, expected] of Object.entries(locked.packages)) {
    if (!key.startsWith('node_modules/') || expected.dev) continue;
    const found = installed.packages?.[key];
    if (!found || found.version !== expected.version || !expected.integrity || found.integrity !== expected.integrity) {
      throw new Error('HUIXIN_DEPENDENCY_MISMATCH: ' + key);
    }
    packages.add(key);
  }
  const dependencyPrefixes = [...packages].map(name => name.slice('node_modules/'.length) + '/');
  const items = huixinResources(workspace);
  const add = (sourceRoot, relative, target) => items.push({ source: safeFile(sourceRoot, relative), target });
  const tree = (sourceRoot, targetRoot, accept, packages) => {
    for (const file of collectTree(sourceRoot, accept, packages)) items.push({ source: file.source, target: slash(path.join(targetRoot, file.relative)) });
  };
  for (const file of ['main.cjs', 'preload.cjs', 'packaged-entry.cjs', 'packaged-host.cjs',
    'browser-host.cjs', 'browser-views.cjs', 'browser-driver.cjs']) add(workspace, `desktop/${file}`, `resources/app/desktop/${file}`);
  add(workspace, 'desktop/icon.png', 'resources/app/desktop/icon.png');
  if (platform === 'win32') add(workspace, 'desktop/icon.ico', 'resources/app/desktop/icon.ico');
  add(workspace, 'v05/index.html', 'resources/app/v05/index.html');
  tree(path.join(workspace, 'v05/js'), 'resources/app/v05/js', name => name.endsWith('.js'));
  tree(path.join(workspace, 'v05/css'), 'resources/app/v05/css', name => name.endsWith('.css'));
  tree(path.join(workspace, 'v05/fonts'), 'resources/app/v05/fonts', name => /\.(woff2?|ttf|otf)$/i.test(name));
  tree(path.join(backend, 'app/lib'), 'resources/app/backend/app/lib', backendAsset);
  add(workspace, 'v05/js/group-address.js', 'resources/app/backend/v05/js/group-address.js');
  add(workspace, 'v05/js/markdown.js', 'resources/app/backend/v05/js/markdown.js');
  add(backend, 'app/run-schedule.js', 'resources/app/backend/app/run-schedule.js');
  tree(path.join(backend, 'probes/adapters'), 'resources/app/backend/probes/adapters', name => /\.(js|cjs|mjs|ps1)$/i.test(name));
  tree(path.join(backend, 'probes/lib'), 'resources/app/backend/probes/lib', name => /\.(js|cjs|mjs|ps1)$/i.test(name));
  add(workspace, 'remote/bridge.cjs', 'resources/app/remote/bridge.cjs');
  add(workspace, 'remote/server.cjs', 'resources/app/remote/server.cjs');
  tree(path.join(workspace, 'remote/lib'), 'resources/app/remote/lib', name => /\.(js|cjs|mjs)$/i.test(name));
  for (const file of ['package.json', 'package-lock.json']) add(workspace, 'runtime/pi/' + file, `resources/app/runtime/pi/${file}`);
  tree(path.join(pi, 'node_modules'), 'resources/app/runtime/pi/node_modules', name =>
    runtimeAsset(name, packages, platform, arch),
    dependencyPrefixes);
  const targets = new Set();
  for (const item of items) {
    if (targets.has(item.target.toLowerCase())) throw new Error(`MH_DUPLICATE_PACKAGE_FILE: ${item.target}`);
    targets.add(item.target.toLowerCase());
  }
  return { workspace, items, piVersion: piPackage.version };
}

function planPackage(options = {}) {
  if (process.platform !== 'win32' || process.arch !== 'x64' || Number(process.versions.node.split('.')[0]) !== 24) throw new Error('MH_WINDOWS_X64_NODE24_REQUIRED');
  const electron = fs.realpathSync.native(options.electron || defaultElectronRoot(process.env.LOCALAPPDATA));
  const node = process.execPath;
  if (fs.readFileSync(safeFile(electron, 'version'), 'utf8').trim() !== ELECTRON_VERSION) throw new Error('MH_ELECTRON_VERSION_MISMATCH');
  const plan = planApplication({ ...options, platform: 'win32', arch: 'x64' });
  plan.items.push({ source: safeFile(electron, 'electron.exe'), target: PACKAGE_IDENTITY.executable });
  for (const file of ELECTRON_FILES) plan.items.push({ source: safeFile(electron, file), target: file });
  for (const file of collectTree(path.join(electron, 'locales'), name => name.endsWith('.pak'))) {
    plan.items.push({ source: file.source, target: 'locales/' + slash(file.relative) });
  }
  plan.items.push({ source: safeFile(path.dirname(node), path.basename(node)), target: 'resources/app/runtime/node.exe' });
  plan.items.push({ source: safeFile(path.dirname(node), 'LICENSE'), target: 'resources/app/runtime/LICENSE' });
  return { ...plan, nodeVersion: process.version };
}

function buildPackage(options = {}) {
  const plan = planPackage(options); // Validate all source boundaries before creating output.
  const rawTag = options.tag ? String(options.tag).trim() : '';
  if (rawTag && !/^[A-Za-z0-9]{1,12}$/.test(rawTag)) throw new Error('MH_PACKAGE_TAG_INVALID');
  const version = `Huixin-${options.date || dateStamp()}${rawTag ? `-${rawTag}` : ''}-win-x64`;
  const output = path.resolve(options.output || path.join(plan.workspace, 'dist', version));
  if (fs.existsSync(output)) throw new Error('MH_OUTPUT_ALREADY_EXISTS');
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.mkdirSync(output); // Atomic refusal if another builder used the same name.
  const files = [];
  for (const item of plan.items) {
    const target = path.join(output, item.target);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(item.source, target, fs.constants.COPYFILE_EXCL);
    const sha256 = HASH(target);
    if (sha256 !== HASH(item.source)) throw new Error(`MH_SOURCE_CHANGED_DURING_COPY: ${item.target}`);
    files.push({ path: item.target, sha256, size: fs.statSync(target).size });
  }
  const exeTarget = path.join(output, PACKAGE_IDENTITY.executable);
  const icoTarget = path.join(output, 'resources/app/desktop/icon.ico');
  const patchScript = path.join(__dirname, 'patch-exe-icon.ps1');
  {
    const psExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    execFileSync(psExe, ['-NoProfile', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-File', patchScript, '-ExePath', exeTarget, '-IcoPath', icoTarget, '-Version', APP_VERSION], {
      windowsHide: true,
      stdio: 'pipe',
    });
    const exeEntry = files.find((f) => f.path === PACKAGE_IDENTITY.executable);
    if (exeEntry) {
      exeEntry.sha256 = HASH(exeTarget);
      exeEntry.size = fs.statSync(exeTarget).size;
    }
  }
  const packageFile = path.join(output, 'resources/app/package.json');
  fs.writeFileSync(packageFile, JSON.stringify(applicationPackage(), null, 2) + '\n', { flag: 'wx' });
  files.push({ path: 'resources/app/package.json', sha256: HASH(packageFile), size: fs.statSync(packageFile).size });
  files.sort((a, b) => a.path.localeCompare(b.path));
  const manifest = { ...PACKAGE_IDENTITY, version, createdAt: new Date().toISOString(), nodeVersion: plan.nodeVersion,
    electronVersion: ELECTRON_VERSION, piVersion: plan.piVersion,
    dataPolicy: 'No user data, sessions, login files or application settings are copied. New data: %LOCALAPPDATA%/Huixin/standalone. Existing legacy profiles are reused in place.', files };
  fs.writeFileSync(path.join(output, 'package-manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' });
  return { output, version, files: files.length, manifestSha256: HASH(path.join(output, 'package-manifest.json')) };
}
function defaultElectronRoot(localAppData) {
  const current = path.join(localAppData, `Huixin/electron-${ELECTRON_VERSION}`);
  const legacy = path.join(localAppData, `MH/electron-${ELECTRON_VERSION}`);
  return [current, legacy].find(dir => fs.existsSync(path.join(dir, 'electron.exe'))) || current;
}
function runCli(prefix = 'HUIXIN') {
  try {
    const output = process.argv.find(arg => arg.startsWith('--output='))?.slice(9);
    const tag = process.argv.find(arg => arg.startsWith('--tag='))?.slice(6);
    const electron = process.argv.find(arg => arg.startsWith('--electron='))?.slice(11);
    const pi = process.argv.find(arg => arg.startsWith('--pi='))?.slice(5);
    process.stdout.write(JSON.stringify(buildPackage({ output, tag, electron, pi })) + '\n');
  } catch (error) { process.stderr.write(prefix + '_PACKAGE_FAILED ' + String(error.message).replace(/^MH_/, prefix + '_') + '\n'); process.exitCode = 1; }
}
module.exports = { PACKAGE_IDENTITY, huixinResources, ELECTRON_FILES, EXCLUDED_DIRECTORIES, collectTree, safeFile, planApplication, applicationPackage, runtimeAsset, planPackage, buildPackage, dateStamp, backendAsset, defaultElectronRoot, runCli };
if (require.main === module) runCli('MH');
