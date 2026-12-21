"use strict";

// GET /api/sessions?light=1: the polled session list as ids and revisions, so
// a page that already holds the sessions does not download them again.
// Synthetic data, random port, no engines.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { tmpDir } = require("./helpers");
const { createRelay } = require("../lib/relay");
const { createAppServer } = require("../lib/http");

async function fixture(t) {
  const dataDir = tmpDir("session-sync");
  const relay = createRelay({
    dataDir, noModelCalls: true,
    resolveEngines: () => [{ id: "codex", name: "Codex", found: true }],
    createCodex: () => { throw new Error("NO_ENGINE"); },
    artifactTimer: false, schedules: { timer: false }, skillRoots: [], mcpSources: [],
  });
  const server = createAppServer({ relay, publicDir: dataDir, port: 0, noModelCalls: true });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await relay.close().catch(() => {});
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const get = async (query) => {
    const response = await fetch(`${base}/api/sessions${query}`);
    return { status: response.status, text: await response.text() };
  };
  const list = async (query) => JSON.parse((await get(query)).text).sessions;
  return { relay, project: path.join(dataDir, "proj"), get, list };
}

test("light list carries the same sessions in the same order as the full list, without their content", async (t) => {
  const f = await fixture(t);
  const a = f.relay.createSession({ project: f.project, engine: "codex" });
  const b = f.relay.createSession({ project: f.project, engine: "codex" });
  const child = f.relay.createSession({ project: f.project, engine: "codex", parentSessionId: a.id });
  const stored = f.relay.store.state.sessions[b.id];
  stored.messages.push({ id: "m1", role: "user", text: "PRIVATE_BODY_".repeat(4000) });
  f.relay.touchSession(stored);

  const full = await f.list("?includeChildren=1");
  const raw = await f.get("?includeChildren=1&light=1");
  assert.equal(raw.status, 200);
  const light = JSON.parse(raw.text).sessions;
  assert.deepEqual(light, full.map((s) => ({ id: s.id, light: true, rev: s.rev, updatedAt: s.updatedAt, parentSessionId: s.parentSessionId || null })));
  assert.equal(light.find((row) => row.id === child.id).parentSessionId, a.id);
  assert.equal(raw.text.includes("PRIVATE_BODY_"), false);
  assert.equal(raw.text.length < 1000, true, `light list is ${raw.text.length} bytes`);

  // The revision in the light list is the one a full read returns, so a
  // caller comparing the two fetches exactly the sessions that changed.
  f.relay.patchSession(a.id, { title: "renamed" });
  const after = await f.list("?includeChildren=1&light=1");
  const changed = after.filter((row) => row.rev !== light.find((old) => old.id === row.id).rev).map((row) => row.id);
  assert.deepEqual(changed, [a.id]);
  const one = JSON.parse((await f.get(`/${encodeURIComponent(a.id)}`)).text);
  assert.equal(one.rev, after.find((row) => row.id === a.id).rev);
  assert.equal(one.title, "renamed");

  // The other list filters still apply.
  assert.deepEqual((await f.list("?light=1")).map((row) => row.id).includes(child.id), false);
  await f.relay.deleteSession(b.id);
  assert.equal((await f.list("?includeChildren=1&light=1")).some((row) => row.id === b.id), false);
});

test("the remote summary list and the plain list are unchanged by the light flag", async (t) => {
  const f = await fixture(t);
  f.relay.createSession({ project: f.project, engine: "codex" });
  const plain = await f.list("?includeChildren=1");
  assert.equal(plain[0].light, undefined);
  assert.equal(Array.isArray(plain[0].messages), true);
  assert.deepEqual(await f.list("?summary=remote&light=1"), await f.list("?summary=remote"));
});
