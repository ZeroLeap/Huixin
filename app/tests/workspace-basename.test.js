"use strict";
// Synthetic files and random-loopback HTTP only. No engines or user data.
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { readProjectFile } = require("../lib/workspace-files");
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mh-basename-"));
  t.after(() => { assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir())); assert.match(path.basename(root), /^mh-basename-/); fs.rmSync(root, { recursive: true, force: true }); });
  const write = (rel, text) => { const dest = path.join(root, rel); fs.mkdirSync(path.dirname(dest), { recursive: true }); fs.writeFileSync(dest, text); return dest; };
  return { root, write };
}
test("explicit basename resolution opens the unique safe source path while exact reads remain exact", t => {
  const f = fixture(t); f.write("v05/js/model.js", "SYNTHETIC_MODEL");
  const out = readProjectFile(f.root, "model.js", { resolveBasename: true });
  assert.equal(out.path, "v05/js/model.js"); assert.equal(out.text, "SYNTHETIC_MODEL");
  assert.equal(out.resolution.requestedPath, "model.js");
  assert.throws(() => readProjectFile(f.root, "model.js"), e => e.statusCode === 404);
  f.write("model.js", "ROOT_WINS");
  assert.equal(readProjectFile(f.root, "model.js", { resolveBasename: true }).text, "ROOT_WINS");
});
test("same-name ambiguity exposes safe candidates without reading either file, and exact selection remains available", t => {
  const f = fixture(t); f.write("one/model.js", "ONE"); f.write("two/model.js", "TWO");
  let error, reads = 0; const read = fs.readSync;
  fs.readSync = function(...args) { reads++; return read.apply(this, args); };
  try { readProjectFile(f.root, "model.js", { resolveBasename: true }); } catch (e) { error = e; } finally { fs.readSync = read; }
  assert.equal(reads, 0, "An ambiguity must not read either candidate's contents");
  assert.equal(error.statusCode, 409); assert.equal(error.code, "PROJECT_FILE_RESOLUTION");
  assert.deepEqual(error.fileResolution.candidates, ["one/model.js", "two/model.js"]);
  assert.equal(error.fileResolution.complete, true); assert.equal(error.fileResolution.reason, "ambiguous");
  assert.equal(readProjectFile(f.root, "two/model.js").text, "TWO");
});
test("basename resolution cannot bypass private links hardlinks or explicit path validation", t => {
  const f = fixture(t); f.write("safe/model.js", "SAFE"); f.write(".git/model.js", "PRIVATE");
  f.write(".env", "PRIVATE"); f.write("safe/.env", "PRIVATE");
  const outside = path.join(f.root, "outside-source.txt"); fs.writeFileSync(outside, "OUTSIDE");
  fs.linkSync(outside, path.join(f.root, "model.js"));
  assert.throws(() => readProjectFile(f.root, "model.js", { resolveBasename: true }), e => e.statusCode === 403);
  for (const name of [".env", "../model.js", "C:/model.js", "./model.js", "safe/model.js"]) {
    assert.throws(() => readProjectFile(f.root, name, { resolveBasename: true }), e => [400, 403].includes(e.statusCode));
  }
  const linked = path.join(f.root, "linked"); fs.symlinkSync(path.dirname(outside), linked, process.platform === "win32" ? "junction" : "dir");
  fs.unlinkSync(path.join(f.root, "model.js"));
  assert.equal(readProjectFile(f.root, "model.js", { resolveBasename: true }).path, "safe/model.js");
});
test("source search skips declared ignored and dependency entries while exact paths still read normally", t => {
  const f = fixture(t); f.write(".gitignore", "ignored/\n"); f.write("ignored/model.js", "IGNORED");
  f.write("node_modules/x/model.js", "DEPENDENCY"); f.write("src/model.js", "SOURCE");
  f.write("DIST/model.js", "BUILD");
  assert.equal(readProjectFile(f.root, "model.js", { resolveBasename: true }).text, "SOURCE");
  assert.equal(readProjectFile(f.root, "ignored/model.js").text, "IGNORED");
  assert.equal(readProjectFile(f.root, "node_modules/x/model.js").text, "DEPENDENCY");
});
test("incomplete traversal cannot claim a single candidate is unique", t => {
  const f = fixture(t); f.write("src/model.js", "SOURCE");
  const now = Date.now; let calls = 0;
  Date.now = () => ++calls < 3 ? 0 : 5000;
  try { assert.throws(() => readProjectFile(f.root, "model.js", { resolveBasename: true }), e => e.statusCode === 409 && e.fileResolution?.complete === false && e.fileResolution.reason === "incomplete"); }
  finally { Date.now = now; }
});
test("a same-byte ignore rewrite during traversal invalidates its input version instead of claiming uniqueness", t => {
  const f = fixture(t); const ignore = f.write(".gitignore", "ignored/\n"); f.write("src/model.js", "SOURCE"); f.write("ignored/model.js", "OTHER");
  const open = fs.opendirSync; let changed = false;
  fs.opendirSync = function (...args) {
    if (!changed) { changed = true; const old = fs.statSync(ignore); fs.utimesSync(ignore, old.atime, new Date(old.mtimeMs + 10000)); }
    return open.apply(this, args);
  };
  try { assert.throws(() => readProjectFile(f.root, "model.js", { resolveBasename: true }), e => e.statusCode === 409 && e.fileResolution?.complete === false); }
  finally { fs.opendirSync = open; }
});
for (const change of ["content", "create", "delete", "replace"]) test(`ignore ${change} during traversal returns incomplete instead of stale unique resolution`, t => {
  const f = fixture(t); const ignore = path.join(f.root, ".gitignore");
  if (change !== "create") f.write(".gitignore", "ignored/\n");
  f.write("src/model.js", "SOURCE"); f.write("ignored/model.js", "OTHER");
  const open = fs.opendirSync; let changed = false;
  fs.opendirSync = function(...args) {
    if (!changed) {
      changed = true;
      if (change === "delete") fs.unlinkSync(ignore);
      else if (change === "replace") { fs.renameSync(ignore, ignore + ".previous"); fs.writeFileSync(ignore, "ignored/\n"); }
      else fs.writeFileSync(ignore, change === "content" ? "different/\n" : "ignored/\n");
    }
    return open.apply(this, args);
  };
  try { assert.throws(() => readProjectFile(f.root, "model.js", { resolveBasename: true }), e => e.statusCode === 409 && e.fileResolution?.complete === false); }
  finally { fs.opendirSync = open; }
});
test("a skipped same-name hardlink becoming readable cannot turn an old single match into false uniqueness", t => {
  const f = fixture(t), outside = fixture(t); f.write("one/model.js", "ONE");
  const source = outside.write("source.txt", "SECOND"); fs.mkdirSync(path.join(f.root, "two")); fs.linkSync(source, path.join(f.root, "two/model.js"));
  const open = fs.opendirSync; let changed = false;
  fs.opendirSync = function (...args) {
    const dir = open.apply(this, args), close = dir.closeSync.bind(dir);
    dir.closeSync = () => { close(); if (!changed && path.resolve(args[0]) === path.join(f.root, "two")) { changed = true; fs.unlinkSync(source); } };
    return dir;
  };
  try { assert.throws(() => readProjectFile(f.root, "model.js", { resolveBasename: true }), e => e.statusCode === 409 && e.fileResolution?.complete === false); }
  finally { fs.opendirSync = open; }
});
