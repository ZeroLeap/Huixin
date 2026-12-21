'use strict';
// Compile a per-user installer from the audited manifest. Do not recursively
// include a staging tree: stray files must never be published or uninstalled.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { safeFile, PACKAGE_IDENTITY, applicationPackage } = require('./build-mh-windows.cjs');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

function checkPath(value) {
  if (!value || /[\0-\x1f"$!*?<>|]/.test(value)) throw new Error('Unsafe installer path');
  return value;
}

function installerLists(root) {
  const manifest = safeFile(root, 'package-manifest.json');
  const meta = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  if (meta.sourceMark !== PACKAGE_IDENTITY.sourceMark || meta.application !== 'Huixin' ||
      meta.executable !== 'Huixin.exe') throw new Error('Unexpected package');
  const files = new Set(), directories = new Set();
  let size = 0, outDir;
  const install = [], uninstall = [], preflight = [], installPreflight = [];
  for (const item of [...meta.files, { path: 'package-manifest.json' }]) {
    const parts = checkPath(item.path).split('/');
    if (parts.some(p => !p || /[\\:]|[. ]$/.test(p)) || files.has(item.path.toLowerCase())) throw new Error('Invalid package path');
    if (!item.path.startsWith('resources/app/runtime/pi/node_modules/') &&
        parts.some(p => /^(?:extensions|plugins|data|\.mh-local-app|deliverables|\.git|\.env)$/i.test(p))) throw new Error('Private folder in package');
    files.add(item.path.toLowerCase());
    const source = checkPath(safeFile(root, item.path));
    const bytes = fs.readFileSync(source);
    if (item.path !== 'package-manifest.json' && (bytes.length !== item.size || hash(bytes) !== item.sha256)) {
      throw new Error('File changed since packaging: ' + item.path);
    }
    size += bytes.length;
    const target = '$INSTDIR\\' + parts.join('\\');
    parts.pop();
    const dir = parts.length ? '$INSTDIR\\' + parts.join('\\') : '$INSTDIR';
    if (dir !== outDir) { outDir = dir; install.push('SetOutPath "' + dir + '"'); }
    install.push('File "' + source + '"');
    uninstall.push('Delete "' + target + '"');
    while (parts.length) { directories.add(parts.join('\\')); parts.pop(); }
  }
  for (const name of ['huixin.exe', 'resources/app/package.json', 'resources/app/runtime/node.exe', 'resources/app/license']) {
    if (!files.has(name)) throw new Error('Incomplete package: ' + name);
  }
  uninstall.push('IfErrors busy');
  // A moved installation may have been replaced with a junction. Check all
  // directories before writing (upgrade) or deleting the first file, parents first.
  for (const dir of ['', ...[...directories].sort((a, b) => a.length - b.length)]) {
    const folder = dir ? '$INSTDIR\\' + dir : '$INSTDIR';
    preflight.push('Push "' + folder + '"', 'Call un.CheckDirectory');
    installPreflight.push('Push "' + folder + '"', 'Call CheckDirectory');
  }
  for (const dir of [...directories].sort((a, b) => b.length - a.length)) uninstall.push('RMDir "$INSTDIR\\' + dir + '"');
  // Non-empty directories with unrelated files are intentionally retained.
  uninstall.push('ClearErrors');
  return { install, uninstall, preflight, installPreflight, size };
}

function signWindowsBinary(filePath, env = process.env, runExec = execFileSync) {
  const cert = env.HUIXIN_WIN_SIGN_CERT || '';
  const sha1 = env.HUIXIN_WIN_SIGN_SHA1 || '';
  if (!cert && !sha1) return false;
  const signtool = env.HUIXIN_WIN_SIGN_TOOL || 'signtool.exe';
  const timestamp = env.HUIXIN_WIN_SIGN_TIMESTAMP || 'http://timestamp.digicert.com';
  const args = ['sign', '/fd', 'SHA256', '/tr', timestamp, '/td', 'SHA256'];
  if (cert) {
    args.push('/f', checkPath(cert));
    if (env.HUIXIN_WIN_SIGN_PASSWORD) args.push('/p', env.HUIXIN_WIN_SIGN_PASSWORD);
  } else {
    args.push('/sha1', sha1);
  }
  args.push(checkPath(filePath));
  runExec(signtool, args, { windowsHide: true, stdio: 'inherit' });
  return true;
}

function compile({ input, outDir, compiler, overwrite = false, env = process.env }) {
  const root = fs.realpathSync.native(input);
  const { version } = applicationPackage();
  if (!/^\d+\.\d+\.\d+$/.test(version) || JSON.parse(fs.readFileSync(safeFile(root, 'resources/app/package.json'))).version !== version) {
    throw new Error('Application version mismatch');
  }
  const lists = installerLists(root);
  fs.mkdirSync(outDir, { recursive: true });
  const output = path.join(fs.realpathSync.native(outDir), 'Huixin-' + version + '-Setup-x64.exe');
  if (!overwrite && fs.existsSync(output)) throw new Error('Installer already exists');
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'huixin-nsis-'));
  const write = (name, text) => fs.writeFileSync(path.join(temp, name), '\ufeff' + text, { flag: 'wx' });
  const compiled = path.join(temp, 'Huixin-Setup.exe');
  write('config.nsh', ['!define VERSION "' + version + '"', '!define OUT "' + checkPath(compiled) + '"',
    '!define SIZE_KB ' + Math.ceil(lists.size / 1024)].join('\r\n'));
  write('install.nsh', lists.install.join('\r\n'));
  write('install-preflight.nsh', lists.installPreflight.join('\r\n'));
  write('preflight.nsh', lists.preflight.join('\r\n'));
  write('uninstall.nsh', lists.uninstall.join('\r\n'));
  write('setup.nsi', fs.readFileSync(path.join(__dirname, 'huixin-installer.nsi'), 'utf8'));
  const app = path.join(root, 'resources/app');
  fs.copyFileSync(safeFile(app, 'desktop/icon.ico'), path.join(temp, 'icon.ico'));
  fs.copyFileSync(safeFile(app, 'desktop/icon.png'), path.join(temp, 'icon.png'));
  const license = fs.readFileSync(safeFile(app, 'LICENSE'), 'utf8').replace(/\r?\n/g, '\r\n');
  fs.writeFileSync(path.join(temp, 'license.txt'), '\ufeff' + license, 'utf16le');
  // Render the existing app mark in the native wizard's left-hand panel.
  const ps = path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
  const opts = { cwd: temp, windowsHide: true, stdio: 'inherit' };
  execFileSync(ps, ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', [
    "$ErrorActionPreference='Stop'", 'Add-Type -AssemblyName System.Drawing',
    "$i=[Drawing.Image]::FromFile((Join-Path $PWD 'icon.png'))",
    '$b=[Drawing.Bitmap]::new(164,314,[Drawing.Imaging.PixelFormat]::Format24bppRgb)',
    '$g=[Drawing.Graphics]::FromImage($b)', '$g.Clear([Drawing.Color]::FromArgb(246,245,241))',
    '$g.InterpolationMode=[Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic',
    '$g.DrawImage($i,34,91,96,96)', '$g.Dispose()', '$i.Dispose()',
    "$b.Save((Join-Path $PWD 'brand.bmp'),[Drawing.Imaging.ImageFormat]::Bmp)", '$b.Dispose()',
  ].join('; ')], opts);
  execFileSync(compiler, ['/NOCONFIG', '/V2', 'setup.nsi'], opts);
  const signed = signWindowsBinary(compiled, env);
  fs.copyFileSync(compiled, output, overwrite ? 0 : fs.constants.COPYFILE_EXCL);
  return { output, signed, sha256: hash(fs.readFileSync(output)), bytes: fs.statSync(output).size };
}

module.exports = { installerLists, signWindowsBinary, compile };
if (require.main === module) {
  const input = process.argv[2];
  if (!input) throw new Error('Usage: node tools/build-installer.cjs <package-directory> [output-directory]');
  console.log(JSON.stringify(compile({ input, outDir: process.argv[3] || path.resolve(__dirname, '../dist'),
    compiler: process.env.MAKENSIS || 'makensis.exe' })));
}
