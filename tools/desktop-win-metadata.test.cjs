'use strict';
// All inputs are synthetic except the project's public icon. No PE fixture is launched.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const script = path.join(__dirname, 'patch-exe-icon.ps1');
const icon = path.resolve(__dirname, '../desktop/icon.ico');
const appVersion = require('../package.json').version;

function certificateOffset(bytes) {
  const optionalHeader = bytes.readUInt32LE(0x3c) + 24;
  return optionalHeader + (bytes.readUInt16LE(optionalHeader) === 0x20b ? 112 : 96) + 4 * 8;
}

function patch(exe, ico = icon, version) {
  const ps = path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
  const command = [
    "$ErrorActionPreference = 'Stop'",
    '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)',
    'try {',
    '  $options = @{}',
    '  if ($env:HX_VERSION) { $options.Version = $env:HX_VERSION }',
    '  $null = & $env:HX_SCRIPT -ExePath $env:HX_EXE -IcoPath $env:HX_ICO @options',
    '  [Diagnostics.FileVersionInfo]::GetVersionInfo($env:HX_EXE) | ConvertTo-Json -Compress',
    '} catch { [Console]::Error.WriteLine($_.Exception.GetBaseException().Message); exit 1 }',
  ].join('\n');
  const result = spawnSync(ps, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', command], {
    windowsHide: true, encoding: 'utf8', timeout: 30000,
    env: { ...process.env, HX_SCRIPT: script, HX_EXE: exe, HX_ICO: ico, HX_VERSION: version || '' },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(result.stderr);
  return JSON.parse(result.stdout);
}

test('Windows release metadata on isolated executable copies', { skip: process.platform !== 'win32' }, async t => {
  const parent = fs.realpathSync.native(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(parent, 'huixin-pe-'));
  t.after(() => {
    assert.equal(fs.realpathSync.native(dir), dir);
    assert.equal(path.dirname(dir), parent);
    assert.match(path.basename(dir), /^huixin-pe-[a-zA-Z0-9]+$/);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // Supplying a null .res header prevents csc adding a neutral VERSIONINFO
  // resource that would take priority over Electron's en-US resource.
  const header = Buffer.alloc(32);
  header.writeUInt32LE(32, 4);
  header.writeUInt16LE(0xffff, 8);
  header.writeUInt16LE(0xffff, 12);
  fs.writeFileSync(path.join(dir, 'fixture.res'), header);
  fs.writeFileSync(path.join(dir, 'fixture.cs'), 'public class Fixture { public static void Main() {} }');
  const csc = path.join(process.env.SystemRoot, 'Microsoft.NET/Framework64/v4.0.30319/csc.exe');
  execFileSync(csc, ['/nologo', '/target:winexe', '/win32res:fixture.res', '/out:fixture.exe', 'fixture.cs'],
    { cwd: dir, windowsHide: true, timeout: 30000 });
  const source = path.join(dir, 'fixture.exe');
  const initial = fs.readFileSync(source);
  const copy = () => {
    const dest = path.join(fs.mkdtempSync(path.join(dir, '彗心 ')), 'Huixin.exe');
    fs.copyFileSync(source, dest, fs.constants.COPYFILE_EXCL);
    return dest;
  };

  await t.test('writes the default product, file properties and every icon size', () => {
    const exe = copy();
    const info = patch(exe);
    const publisher = '彗心（Huixin）项目著作权人';
    assert.equal(info.FileDescription, '彗心');
    assert.equal(info.ProductName, '彗心');
    assert.equal(info.CompanyName, publisher);
    assert.equal(info.LegalCopyright, 'Copyright © 2026 ' + publisher);
    assert.equal(info.InternalName, 'Huixin');
    assert.equal(info.OriginalFilename, 'Huixin.exe');
    assert.equal(info.FileVersion, appVersion);
    assert.equal(info.ProductVersion, appVersion);
    const bytes = fs.readFileSync(exe);
    assert.equal(bytes.readBigUInt64LE(certificateOffset(bytes)), 0n);
    const ico = fs.readFileSync(icon);
    const count = ico.readUInt16LE(4);
    const group = Buffer.alloc(6 + 14 * count);
    ico.copy(group, 0, 0, 6);
    for (let i = 0; i < count; i++) {
      const entry = 6 + i * 16;
      const start = ico.readUInt32LE(entry + 12);
      assert.ok(bytes.includes(ico.subarray(start, start + ico.readUInt32LE(entry + 8))));
      ico.copy(group, 6 + i * 14, entry, entry + 12);
      group.writeUInt16LE(i + 1, 6 + i * 14 + 12);
    }
    assert.ok(bytes.includes(group));
    assert.deepEqual(fs.readFileSync(source), initial);
  });

  await t.test('writes both numeric and text versions and rejects overflowing components', () => {
    const exe = copy();
    const info = patch(exe, icon, '12.34.56.78');
    for (const key of ['File', 'Product']) {
      assert.equal(info[key + 'Version'], '12.34.56.78');
      assert.deepEqual(['Major', 'Minor', 'Build', 'Private'].map(part => info[key + part + 'Part']), [12, 34, 56, 78]);
    }
    const before = fs.readFileSync(exe);
    assert.throws(() => patch(exe, icon, '0.65536.1'), /HUIXIN_VERSION_OUT_OF_RANGE/);
    assert.deepEqual(fs.readFileSync(exe), before);
  });

  await t.test('refuses the source, hard links and PE files with a certificate directory', () => {
    assert.throws(() => patch(source), /HUIXIN_STAGED_COPY_REQUIRED/);
    const hardlink = path.join(dir, 'Huixin.exe');
    fs.linkSync(source, hardlink);
    assert.throws(() => patch(hardlink), /HUIXIN_STAGED_COPY_REQUIRED/);
    assert.deepEqual(fs.readFileSync(source), initial);
    const exe = copy();
    const marked = Buffer.from(initial);
    marked.writeUInt32LE(marked.length, certificateOffset(marked));
    fs.writeFileSync(exe, marked);
    assert.throws(() => patch(exe), /HUIXIN_UNSIGNED_INPUT_REQUIRED/);
    assert.deepEqual(fs.readFileSync(exe), marked);
  });

  await t.test('a malformed last icon frame cannot partially update the executable', () => {
    const exe = copy();
    const broken = path.join(dir, 'truncated.ico');
    const ico = fs.readFileSync(icon);
    ico.writeUInt32LE(0xffffffff, 6 + (ico.readUInt16LE(4) - 1) * 16 + 12);
    fs.writeFileSync(broken, ico);
    assert.throws(() => patch(exe, broken), /Invalid ICO frame/);
    assert.deepEqual(fs.readFileSync(exe), initial);
  });
});
