'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { runtimeAsset, applicationPackage, PACKAGE_IDENTITY } = require('./build-mh-windows.cjs');
const { installerLists } = require('./build-installer.cjs');

test('package identity, desktop code and root metadata agree', () => {
  const app = applicationPackage();
  assert.equal(app.version, require('../desktop/package.json').version);
  assert.equal(app.version, require('../package.json').version);
  assert.equal(app.productName, '彗心');
  assert.equal(app.main, 'desktop/packaged-entry.cjs');
  assert.equal(PACKAGE_IDENTITY.sourceMark, require('../package.json').sourceMark);
});

test('Pi allows locked modules and one native platform only', () => {
  const packages = new Set(['node_modules/dep', 'node_modules/@sdk/extension', 'node_modules/dep/node_modules/inner']);
  const keep = name => runtimeAsset(name, packages, 'darwin', 'arm64');
  for (const name of ['dep/index.js', '@sdk/extension/index.js', 'dep/node_modules/inner/README.md',
    'dep/wasm/quickjs.wasm', 'dep/native/prebuilds/darwin-arm64/platform.node']) assert.ok(keep(name), name);
  for (const name of ['dep/native/prebuilds/win32-x64/win.node', 'dep/native/prebuilds/darwin-x64/native.node',
    'dep/unexpected.node', 'extra/leak.js', 'dep/node_modules/extra/file.js', 'dep/source.js.map',
    'dep/defs.d.ts', '@sdk/other/index.js', '.package-lock.json']) assert.ok(!keep(name), name);
});

function fixture(t) {
  const parent = fs.realpathSync.native(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(parent, 'huixin-installer-'));
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync.native(dir)), parent);
    assert.match(path.basename(dir), /^huixin-installer-[a-zA-Z0-9]+$/);
    fs.rmSync(dir, { recursive: true });
  });
  const files = [];
  for (const name of ['Huixin.exe', 'resources/app/runtime/node.exe', 'resources/app/package.json', 'resources/app/LICENSE']) {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, name);
    files.push({ path: name, size: name.length, sha256: crypto.createHash('sha256').update(name).digest('hex') });
  }
  const write = extra => fs.writeFileSync(path.join(dir, 'package-manifest.json'),
    JSON.stringify({ ...PACKAGE_IDENTITY, files: [...files, ...extra] }));
  write([]);
  return { dir, write };
}

test('installer and uninstaller use only manifest paths and reject mutations', t => {
  const { dir } = fixture(t);
  fs.writeFileSync(path.join(dir, 'unrelated.txt'), 'synthetic');
  const { install, uninstall, preflight } = installerLists(dir);
  assert.equal(install.filter(line => line.startsWith('File ')).length, 5);
  assert.equal(uninstall.filter(line => line.startsWith('Delete ')).length, 5);
  assert.deepEqual(preflight.filter(line => line.startsWith('Push ')), [
    'Push "$INSTDIR"', 'Push "$INSTDIR\\resources"', 'Push "$INSTDIR\\resources\\app"',
    'Push "$INSTDIR\\resources\\app\\runtime"',
  ]);
  const setup = fs.readFileSync(path.join(__dirname, 'huixin-installer.nsi'), 'utf8');
  assert.match(setup, /GetFileAttributesW[\s\S]*0x400[\s\S]*"preflight\.nsh"[\s\S]*"uninstall\.nsh"/);
  assert.doesNotMatch(setup, /RMDir\s+\/r\b|taskkill|HKLM/i);
  assert.doesNotMatch([...install, ...uninstall].join('\n'), /unrelated\.txt|\/r\b|\*|\.mh-local-app/i);
  fs.appendFileSync(path.join(dir, 'Huixin.exe'), 'changed');
  assert.throws(() => installerLists(dir), /changed/);
});

test('private files, ambiguous names and NSIS metacharacters fail closed', t => {
  const { dir, write } = fixture(t);
  for (const name of ['../a', 'Huixin.EXE', 'path//file', 'extensions/index.js', 'resources/app/data/state.json',
    'other\\file', 'a:stream', 'name.', 'a/$INSTDIR', 'name"!', 'payload*']) {
    write([{ path: name }]);
    assert.throws(() => installerLists(dir), /Invalid package path|Unsafe installer path|Private folder/, name);
  }
});
