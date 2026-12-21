"use strict";
// Synthetic, independent project files only. No engines or user history.
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { readProjectFile, TREE_LIMITS } = require("../lib/workspace-files");
const pageBytes = 128 * 1024, large = TREE_LIMITS.maxTextBytes + 1;

function fixture(t, body) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mh-text-preview-"));
  t.after(() => {
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
    assert.match(path.basename(root), /^mh-text-preview-/);
    fs.rmSync(root, { recursive: true, force: true });
  });
  const name = "多页 文本.md", file = path.join(root, name);
  fs.writeFileSync(file, body);
  return { file, root, name, read: (options = {}) => readProjectFile(root, name, { preview: true, ...options }) };
}

test("large text preview is opt-in and bounded, with exact UTF-8 bytes across long lines, CRLF and interior BOM", t => {
  const body = Buffer.from("a".repeat(pageBytes - 2) + "𠮷中" + "b".repeat(pageBytes - 9) + "\r\n\ufeff" + "汉字𠮷é".repeat(190000));
  const { root, name, read } = fixture(t, body);
  assert.throws(() => readProjectFile(root, name), { statusCode: 413 });
  assert.throws(() => readProjectFile(root, name, { raw: true }), { statusCode: 415 });
  let offset = 0, previewRevision = "", pages = 0;
  do {
    let bytesRead = 0;
    const original = fs.readSync;
    fs.readSync = function (...args) { const n = original.apply(this, args); bytesRead += n; return n; };
    let result;
    try { result = read({ offset: String(offset), previewRevision }); }
    finally { fs.readSync = original; }
    assert.ok(bytesRead <= pageBytes + 4096 + 4, "each request reads one bounded page and a small header");
    assert.equal(result.kind, "text"); assert.equal(result.path, name); assert.equal(result.source, "workspace");
    assert.equal(result.size, body.length); assert.equal(result.revision, undefined); assert.equal(result.body, undefined);
    assert.match(result.previewRevision, /^[a-f0-9]{64}$/);
    if (previewRevision) assert.equal(result.previewRevision, previewRevision);
    previewRevision = result.previewRevision;
    const { end, nextOffset } = result.page;
    assert.equal(result.page.offset, offset);
    assert.ok(end > offset && end <= offset + pageBytes);
    assert.deepEqual(Buffer.from(result.text), body.subarray(offset, end));
    assert.equal(nextOffset, end === body.length ? null : end);
    assert.ok(!result.text.endsWith("\r"));
    assert.ok(++pages < 30);
    offset = nextOffset;
  } while (offset !== null);
  assert.ok(pages > 2);
  assert.equal(read({ offset: 0, previewRevision }).page.offset, 0);
});

test("page cursors reject missing versions, non-byte offsets and edits between requests", t => {
  const { file, read } = fixture(t, "中文" + "a".repeat(large));
  const { previewRevision, page } = read();
  for (const offset of [1, 2, -1, "1e4", "01", ".2", "9999999999999999", large + 6]) {
    assert.throws(() => read({ offset, previewRevision }), { statusCode: 400 });
  }
  for (const options of [{ raw: true }, { offset: page.nextOffset }, { previewRevision: "stale" },
    { preview: false, offset: 100, previewRevision }]) {
    assert.throws(() => read(options), { statusCode: 400 });
  }
  const next = { offset: page.nextOffset, previewRevision };
  fs.writeFileSync(file, "已变" + "a".repeat(large));
  assert.throws(() => read(next), { statusCode: 409 });
  fs.writeFileSync(file, "small");
  assert.throws(() => read(next), { statusCode: 409 });
  assert.deepEqual(read(), read({ preview: false }));
});

test("short reads preserve page identity and edits beyond the header invalidate it", t => {
  const { file, read } = fixture(t, "x".repeat(large));
  const first = read(), next = { offset: first.page.nextOffset, previewRevision: first.previewRevision };
  const original = fs.readSync;
  fs.readSync = function (fd, buffer, offset, size, position) {
    return original.call(this, fd, buffer, offset, Math.min(1024, size), position);
  };
  try {
    const second = read(next);
    assert.equal(second.previewRevision, first.previewRevision);
    assert.equal(second.text, "x".repeat(pageBytes));
  } finally { fs.readSync = original; }
  const previous = fs.statSync(file);
  fs.writeFileSync(file, "x".repeat(large - 1) + "y");
  fs.utimesSync(file, previous.atime, new Date(previous.mtimeMs + 10000));
  assert.throws(() => read(next), { statusCode: 409 });
});

test("paged previews preserve location and binary checks, including invalid UTF-8 at EOF", t => {
  const { root, file, name, read } = fixture(t, Buffer.alloc(large));
  for (const value of ["../outside", ".env", ".git/config"]) {
    assert.throws(() => readProjectFile(root, value, { preview: true }), { statusCode: value === "../outside" ? 400 : 403 });
  }
  for (const leading of [0, 0xff]) {
    const body = Buffer.alloc(large, 65); body[0] = leading; fs.writeFileSync(file, body);
    const binary = read();
    assert.equal(binary.kind, "binary"); assert.equal(binary.text, undefined); assert.equal(binary.body, undefined);
  }
  const body = Buffer.alloc(large, 65); body[large - 1] = 0xe4; fs.writeFileSync(file, body);
  assert.equal(read({ offset: large - 4, previewRevision: read().previewRevision }).kind, "binary");
  fs.linkSync(file, path.join(root, "hard-link.md"));
  assert.throws(() => readProjectFile(root, name, { preview: true }), { statusCode: 403 });
});

test("a change during a page read is never returned as a valid page", t => {
  const { file, read } = fixture(t, "a".repeat(large));
  const original = fs.readSync;
  fs.readSync = function (...args) {
    const n = original.apply(this, args);
    if (n > 4096) fs.truncateSync(file, large - 1);
    return n;
  };
  try { assert.throws(() => read(), { statusCode: 409 }); }
  finally { fs.readSync = original; }
});
