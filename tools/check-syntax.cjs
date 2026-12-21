'use strict';
// Parses every source file without running it. The project has no build step
// and no linter, so this is the cheapest way to catch a file that no longer
// parses before a test run or a start. Usage: node tools/check-syntax.cjs
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const DIRS = ['app', 'probes', 'remote', 'v05/js', 'tools', 'desktop'];
const SKIP = new Set(['node_modules', 'dist', 'build', '.artifacts', '.mh-local-app', 'vendor']);

function walk(dir, out) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (/\.(js|cjs)$/.test(entry.name)) out.push(full);
  }
  return out;
}

const files = DIRS.filter((dir) => fs.existsSync(path.join(root, dir))).flatMap((dir) => walk(path.join(root, dir), []));
const failures = [];
for (const file of files) {
  let source = fs.readFileSync(file, 'utf8');
  if (source.startsWith('#!')) source = '//' + source;
  // Node files are compiled the way `require` compiles them, so a top-level
  // `return` is accepted exactly where Node accepts it.
  const wrapped = '(function (exports, require, module, __filename, __dirname) {' + source + '\n})';
  try { new vm.Script(wrapped, { filename: file }); }
  catch (error) { failures.push(path.relative(root, file) + ': ' + error.message); }
}

if (failures.length) {
  console.error(failures.join('\n'));
  console.error(`\n${failures.length} of ${files.length} files do not parse`);
  process.exit(1);
}
console.log(`${files.length} files parse`);
