"use strict";
// Real temporary files/hardlinks, fake ACP transport; never starts a CLI.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { GrokAcpAdapter } = require("../adapters/grok-acp");
function fixture(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mh-acp-identity-")), project = path.join(dir, "project");
  fs.mkdirSync(project);
  t.after(() => { const target = path.resolve(dir); assert.equal(path.dirname(target).toLowerCase(), path.resolve(os.tmpdir()).toLowerCase()); assert.ok(path.basename(target).startsWith("mh-acp-identity-")); fs.rmSync(target, { recursive: true, force: true }); });
  const adapter = new GrokAcpAdapter({ fake: true, cwd: project, projectRoot: project, command: "synthetic-no-spawn", fsWriteMode: "allow-in-project", ...options });
  return { dir, project, adapter, write: (file, content) => adapter._onServerRequest("fs/write_text_file", { path: file, content }, 1) };
}
test("ACP refuses a project hardlink to an outside file before changing either inode", async t => {
  const f = fixture(t), outside = path.join(f.dir, "outside.txt"), link = path.join(f.project, "alias.txt");
  fs.writeFileSync(outside, "ORIGINAL_OUTSIDE"); fs.linkSync(outside, link);
  const before = fs.statSync(outside, { bigint: true });
  assert.ok(before.nlink > 1n); assert.equal(fs.statSync(link, { bigint: true }).ino, before.ino);
  await assert.rejects(f.write(link, "MUST_NOT_WRITE"), /hard.?link|multiple links/i);
  assert.equal(fs.readFileSync(outside, "utf8"), "ORIGINAL_OUTSIDE"); assert.equal(fs.readFileSync(link, "utf8"), "ORIGINAL_OUTSIDE");
});
test("ACP opened file identity is checked before a replaced path can be overwritten", async t => {
  const f = fixture(t), target = path.join(f.project, "target.txt"), replacement = path.join(f.project, "replacement.txt"), original = path.join(f.project, "original.txt");
  fs.writeFileSync(target, "ORIGINAL"); fs.writeFileSync(replacement, "REPLACEMENT_UNCHANGED");
  const open = fs.openSync; let swapped = false;
  fs.openSync = function (file, ...args) {
    if (!swapped && path.resolve(String(file)).toLowerCase() === path.resolve(target).toLowerCase()) {
      swapped = true; fs.renameSync(target, original); fs.renameSync(replacement, target);
    }
    return open.call(this, file, ...args);
  };
  try { await assert.rejects(f.write(target, "MUST_NOT_WRITE"), /identity|changed/i); }
  finally { fs.openSync = open; }
  assert.equal(swapped, true); assert.equal(fs.readFileSync(target, "utf8"), "REPLACEMENT_UNCHANGED"); assert.equal(fs.readFileSync(original, "utf8"), "ORIGINAL");
});
test("ACP still creates and rewrites normal single-link files including shorter UTF-8 output", async t => {
  const f = fixture(t), file = path.join(f.project, "normal.txt");
  await f.write(file, "long initial value"); await f.write(file, "短");
  assert.equal(fs.readFileSync(file, "utf8"), "短"); assert.equal(fs.statSync(file).size, Buffer.byteLength("短"));
  await f.write(file, ""); assert.equal(fs.readFileSync(file, "utf8"), "");
});
test("ACP read-only and outside-project denials preserve existing bytes", async t => {
  const f = fixture(t), outside = path.join(f.dir, "outside.txt"), file = path.join(f.project, "normal.txt");
  fs.writeFileSync(outside, "OUTSIDE"); fs.writeFileSync(file, "INSIDE");
  await assert.rejects(f.write(outside, "bad"), /outside/);
  f.adapter.setFsWriteMode("deny"); await assert.rejects(f.write(file, "bad"), /disabled/);
  assert.equal(fs.readFileSync(outside, "utf8"), "OUTSIDE"); assert.equal(fs.readFileSync(file, "utf8"), "INSIDE");
});
test("ACP reverse RPC returns a bound hardlink refusal and still accepts a subsequent normal write", async t => {
  const f = fixture(t), outside = path.join(f.dir, "outside.txt"), link = path.join(f.project, "alias.txt"), normal = path.join(f.project, "normal.txt");
  fs.writeFileSync(outside, "RPC_ORIGINAL"); fs.linkSync(outside, link);
  await f.adapter.start();
  try {
    const send = (id, file, content) => f.adapter.client.ingestLine(JSON.stringify({ jsonrpc: "2.0", id, method: "fs/write_text_file", params: { path: file, content } }));
    send(701, link, "MUST_NOT_WRITE");
    await new Promise(resolve => setImmediate(resolve));
    const refused = f.adapter.client.written.map(line => JSON.parse(line)).find(row => row.id === 701);
    assert.equal(refused.error.code, -32602); assert.match(refused.error.message, /hard links/i); assert.equal(refused.result, undefined);
    assert.equal(fs.readFileSync(outside, "utf8"), "RPC_ORIGINAL");
    send(702, normal, "NORMAL_RPC_WRITE");
    await new Promise(resolve => setImmediate(resolve));
    const accepted = f.adapter.client.written.map(line => JSON.parse(line)).find(row => row.id === 702);
    assert.deepEqual(accepted.result, {}); assert.equal(accepted.error, undefined); assert.equal(fs.readFileSync(normal, "utf8"), "NORMAL_RPC_WRITE");
  } finally { await f.adapter.close(); }
});
