'use strict';
// The package bootstrap is imported as a library. No Electron, CLI, build, or live user data.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { resolveDataRoot } = require('../desktop/packaged-entry.cjs');
const { createBundledService } = require('../desktop/packaged-host.cjs');
const builder = require('./build-huixin-windows.cjs');

function fixture(t) {
  const parent = fs.realpathSync.native(os.tmpdir());
  const root = fs.mkdtempSync(path.join(parent, 'huixin-desktop-'));
  t.after(() => {
    assert.equal(path.dirname(path.resolve(root)), parent);
    assert.match(path.basename(root), /^huixin-desktop-[a-zA-Z0-9]+$/);
    fs.rmSync(root, { recursive: true, force: true });
  });
  const app = path.join(root, 'package/resources/app');
  fs.mkdirSync(app, { recursive: true });
  const local = path.join(root, 'Local');
  const current = path.join(local, 'Huixin/standalone');
  const legacy = path.join(local, 'MH/standalone');
  return { root, app, local, current, legacy, resolve: (args = []) => resolveDataRoot(args, app, local) };
}
function markInitialized(dir, marker) {
  fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'data/state.json'), marker);
}

test('a new installation creates only the Huixin data root, never the legacy path', t => {
  const { resolve, current, legacy } = fixture(t);
  assert.throws(() => resolve(['--data-root=']), /ABSOLUTE_DATA_ROOT_REQUIRED/);
  assert.equal(fs.existsSync(current), false);
  assert.equal(resolve(), fs.realpathSync.native(current));
  assert.equal(fs.existsSync(legacy), false);
});

test('one initialized profile wins over an empty directory, then Huixin wins ties without merging data', t => {
  const { root, resolve, current, legacy } = fixture(t);
  fs.mkdirSync(legacy, { recursive: true });
  assert.equal(resolve(), fs.realpathSync.native(legacy));
  assert.equal(fs.existsSync(current), false);
  fs.mkdirSync(current, { recursive: true });
  assert.equal(resolve(), fs.realpathSync.native(current));
  markInitialized(legacy, 'synthetic old');
  assert.equal(resolve(), fs.realpathSync.native(legacy));
  markInitialized(current, 'synthetic new');
  assert.equal(resolve(), fs.realpathSync.native(current));
  const explicit = path.join(root, 'chosen');
  assert.equal(resolve(['--data-root=' + explicit]), fs.realpathSync.native(explicit));
  assert.equal(resolve(['--data-root=' + legacy]), fs.realpathSync.native(legacy));
  assert.equal(fs.readFileSync(path.join(legacy, 'data/state.json'), 'utf8'), 'synthetic old');
  assert.equal(fs.readFileSync(path.join(current, 'data/state.json'), 'utf8'), 'synthetic new');
});

test('automatic reuse rejects files, junctions and indirect writes into a package', t => {
  const { app, local, resolve, legacy, current } = fixture(t);
  fs.mkdirSync(path.dirname(legacy), { recursive: true });
  fs.writeFileSync(legacy, 'synthetic non-directory');
  assert.throws(() => resolve(), /UNSAFE_DEFAULT_DATA_DIRECTORY/);
  const junction = path.join(local, 'Huixin');
  fs.symlinkSync(app, junction, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => resolve(), /UNSAFE_DEFAULT_DATA_DIRECTORY/);
  assert.throws(() => resolve(['--data-root=' + current]), /OUTSIDE_PACKAGE/);
  assert.equal(fs.existsSync(path.join(app, 'standalone')), false);
});

test('a recoverable legacy snapshot takes priority over an empty current directory', t => {
  const { resolve, current, legacy } = fixture(t);
  fs.mkdirSync(current, { recursive: true });
  fs.mkdirSync(path.join(legacy, 'data'), { recursive: true });
  fs.writeFileSync(path.join(legacy, 'data/state.json.last-good'), 'synthetic recovery');
  assert.equal(resolve(), fs.realpathSync.native(legacy));
  assert.equal(fs.existsSync(path.join(legacy, 'data/state.json')), false);
});

test('standalone activation does not reset the engine when only a recovery snapshot exists', async t => {
  const { app, legacy } = fixture(t);
  const lib = path.join(app, 'backend/app/lib');
  fs.mkdirSync(lib, { recursive: true });
  fs.writeFileSync(path.join(lib, 'relay.js'), `
    exports.createRelay = () => ({
      activatePersistence() {}, patchSettings() { throw new Error("reset recovered preferences"); }, async close() {},
    });
  `);
  fs.writeFileSync(path.join(lib, 'http.js'), 'exports.createAppServer = () => ({ async closeRemoteControl() {} });');
  fs.mkdirSync(path.join(legacy, 'data'), { recursive: true });
  fs.writeFileSync(path.join(legacy, 'data/state.json.last-good'), 'synthetic recovery');
  const service = await createBundledService(app, legacy);
  try { assert.doesNotThrow(() => service.activate()); }
  finally { await service.close(); }
});

test('new and legacy build entry points share the manifest logic and prefer an available current runtime', t => {
  const { local } = fixture(t);
  assert.equal(builder, require('./build-mh-windows.cjs'));
  const current = path.join(local, 'Huixin/electron-45.7.0');
  const legacy = path.join(local, 'MH/electron-45.7.0');
  fs.mkdirSync(current, { recursive: true });
  fs.mkdirSync(legacy, { recursive: true });
  assert.equal(builder.defaultElectronRoot(local), current);
  fs.writeFileSync(path.join(legacy, 'electron.exe'), 'fixture');
  assert.equal(builder.defaultElectronRoot(local), legacy);
  fs.writeFileSync(path.join(current, 'electron.exe'), 'fixture');
  assert.equal(builder.defaultElectronRoot(local), current);
});

test('Huixin identifies the same source in every package and keeps its own notices separate from Electron', t => {
  assert.deepEqual(builder.PACKAGE_IDENTITY, {
    application: 'Huixin', displayName: '彗心', executable: 'Huixin.exe', sourceMark: 'HX-5F9C-27AD-81E6',
  });
  const { root } = fixture(t);
  const resources = [
    'LICENSE', 'THIRD_PARTY_NOTICES.md',
    'v05/fonts/Geist-OFL.txt', 'v05/fonts/GeistMono-OFL.txt', 'v05/fonts/NotoSansSC-OFL.txt',
    'v05/assets/swarm-mark.png', 'v05/assets/swarm-mark-idle.webp', 'v05/assets/swarm-mark-live.webp',
  ];
  for (const file of [...resources, 'v05/assets/local-preview.png', 'v05/fonts/notes.txt']) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), 'synthetic');
  }
  const planned = builder.huixinResources(root);
  assert.deepEqual(planned.map(item => item.target).sort(), resources.map(file => 'resources/app/' + file).sort());
  for (const item of planned) assert.equal(item.source, path.join(root, item.target.slice('resources/app/'.length)));
  fs.renameSync(path.join(root, 'LICENSE'), path.join(root, 'LICENSE-missing'));
  assert.throws(() => builder.huixinResources(root), { code: 'ENOENT' });
});

test('the package keeps the extension host and SDK code while excluding personal plugins and registrations', t => {
  const { root } = fixture(t);
  for (const file of ['extensions/foo/server.js', 'private/Plugins/script.js', 'huixin-extensions.json',
    'extensions-host.js', 'sdk/core/extensions/index.js', 'sdk/.mh-local-app/secret.js']) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), 'synthetic');
  }
  const paths = prefixes => builder.collectTree(root, undefined, prefixes).map(item => item.relative).sort();
  assert.deepEqual(paths(), ['extensions-host.js']);
  assert.deepEqual(paths(['sdk/']), ['extensions-host.js', path.join('sdk', 'core/extensions/index.js')]);
});
