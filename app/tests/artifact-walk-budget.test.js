"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { snapshotProject, diffSnapshots } = require("../lib/artifacts");

test("a flat project stops before the next file after the scan budget expires, even on cache hits", t => {
  const temp = path.resolve(os.tmpdir());
  const root = fs.mkdtempSync(path.join(temp, "mh-flat-budget-"));
  t.after(() => {
    assert.equal(path.dirname(root), temp);
    assert.ok(path.basename(root).startsWith("mh-flat-budget-"));
    fs.rmSync(root, { recursive: true, force: true });
  });
  for (let i = 0; i < 12; i++) fs.writeFileSync(path.join(root, i + ".txt"), "fixture " + i);
  let now = Date.now() + 5000;
  t.mock.method(Date, "now", () => now);
  const statCache = new Map();
  const complete = snapshotProject(root, { statCache });
  assert.equal(complete.truncated, false);
  assert.equal(Object.keys(complete.files).length, 12);

  for (const cached of [false, true]) {
    const scanned = [];
    const partial = snapshotProject(root, {
      maxWalkMs: 10,
      statCache: cached ? statCache : undefined,
      [cached ? "onCachedFile" : "onFile"](rec) {
        scanned.push(rec.rel);
        now += 6;
      },
    });
    assert.equal(scanned.length, 2);
    assert.equal(partial.truncated, true);
    assert.equal(partial.truncationReason, "time");
    assert.deepEqual(Object.keys(partial.files), scanned);
    assert.equal(diffSnapshots(complete, partial).changed, false);
    assert.equal(diffSnapshots(partial, complete).changed, false);
  }
});
