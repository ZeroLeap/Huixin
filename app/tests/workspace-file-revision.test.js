"use strict";
// Synthetic temporary files only; no relay, CLI, credentials or user directories.
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path"), crypto = require("node:crypto");
const { readProjectFile, relativeProjectPath } = require("../lib/workspace-files");
test("current workspace preview revisions follow exact bytes including equal-length edits", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mh-file-revision-"));
  t.after(() => { const resolved = path.resolve(dir); assert.equal(path.dirname(resolved), path.resolve(os.tmpdir())); assert.ok(path.basename(resolved).startsWith("mh-file-revision-")); fs.rmSync(resolved, { recursive: true, force: true }); });
  const name = "中文 空格.md", file = path.join(dir, name);
  fs.writeFileSync(file, "Alpha"); const a = readProjectFile(dir, name);
  fs.writeFileSync(file, "Bravo"); const b = readProjectFile(dir, name);
  assert.equal(a.source, "workspace"); assert.equal(b.text, "Bravo"); assert.notEqual(a.revision, b.revision);
  assert.equal(b.revision, crypto.createHash("sha256").update("Bravo").digest("hex"));
  fs.writeFileSync(file, "\ufeffBravo");
  assert.equal(readProjectFile(dir, name).text, "Bravo");
  assert.equal(readProjectFile(dir, name, { preserveBom: true }).text, "\ufeffBravo");
  assert.equal(relativeProjectPath(name), name);
  assert.throws(() => relativeProjectPath("../outside"), error => error.statusCode === 400);
  assert.throws(() => relativeProjectPath(".env"), error => error.statusCode === 403);
});
