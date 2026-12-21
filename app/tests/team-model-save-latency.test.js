"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createRelay } = require("../lib/relay");
const { createAppServer } = require("../lib/http");
const { fileOf } = require("../lib/store");

async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mh-model-save-"));
  const dataDir = path.join(root, "data");
  const relay = createRelay({
    dataDir, libraryHome: root, skillRoots: [], mcpSources: [], integrationEnv: {},
    nativeHistory: { home: root, roots: { codex: [] } }, resolveEngines: () => [],
    noModelCalls: true, artifactTimer: false, schedules: { timer: false }, projectMenu: { timer: false },
  });
  const server = createAppServer({ relay, publicDir: root, port: 0 });
  t.after(async () => {
    t.mock.restoreAll();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await relay.close();
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    assert.match(path.basename(root), /^mh-model-save-/);
    fs.rmSync(root, { recursive: true, force: true });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const member = { id: "m_role01", name: "Reviewer", engine: "codex", model: "old" };
  const { space } = relay.createSpace({ name: "fixture", folders: [root], members: [member] });
  const url = "http://127.0.0.1:" + server.address().port + "/api/spaces";
  const patch = model => fetch(url + "/" + space.id, {
    method: "PATCH", headers: { "content-type": "application/json" },
    body: JSON.stringify({ expectedRevision: space.revision, members: [{ ...member, model }] }),
  });
  const read = async () => (await (await fetch(url)).json()).spaces[0];
  const disk = () => JSON.parse(fs.readFileSync(fileOf(dataDir), "utf8"));
  return { relay, space, patch, read, disk };
}

test("member model PATCH keeps the old revision visible on failed persistence", async t => {
  const { relay, space, patch, read, disk } = await fixture(t);
  t.mock.method(fs, "writevSync", () => 0);
  try {
    const res = await patch("failed");
    assert.equal(res.status, 503);
    assert.equal((await res.json()).code, "STORE_DURABILITY_FAILED");
    assert.equal(relay.persistenceHealth().writable, false);
    assert.deepEqual(await read(), space);
    assert.deepEqual(disk().spaces[space.id], space);
  } finally {
    t.mock.restoreAll();
    relay.retryPersistence();
  }
  assert.deepEqual(await read(), space);
  assert.deepEqual(disk().spaces[space.id], space);
});

test("only one simultaneous member model PATCH can consume the same revision", async t => {
  const { space, patch, read, disk } = await fixture(t);
  const responses = await Promise.all([patch("one"), patch("two")]);
  assert.deepEqual(responses.map(r => r.status).sort(), [200, 409]);
  const winner = (await responses.find(r => r.ok).json()).space;
  assert.equal(winner.revision, space.revision + 1);
  assert.deepEqual(await read(), winner);
  assert.deepEqual(disk().spaces[space.id], winner);
});

test("member model PATCH batches small Windows snapshot writes and persists before replying",
  { skip: process.platform !== "win32" }, async t => {
    const { relay, space, patch, disk } = await fixture(t);
    const artifacts = relay.store.state.artifacts;
    for (let i = 0; i < 10000; i++) artifacts["a" + i] = { id: "a" + i, relPath: "合成/" + i, diff: "x".repeat(180) };
    artifacts.large = { id: "large", diff: "y".repeat(2 * 1024 * 1024) };
    let segments = 0;
    const writev = fs.writevSync;
    t.mock.method(fs, "writevSync", (fd, buffers, ...args) => {
      segments += buffers.length;
      // Force one short write in the middle of a packed block.
      if (segments === 1) return writev(fd, [buffers[0].subarray(0, 11)], ...args);
      return writev(fd, buffers, ...args);
    });
    const res = await patch("new");
    assert.equal(res.status, 200);
    const saved = disk();
    assert.deepEqual(saved.spaces[space.id], (await res.json()).space);
    assert.equal(saved.spaces[space.id].members[0].model, "new");
    assert.deepEqual(saved.artifacts, artifacts);
    assert.ok(segments > 1 && segments < 100, "Windows snapshot segments: " + segments);
    assert.equal((await patch("stale")).status, 409);
  });
