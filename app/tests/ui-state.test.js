"use strict";

const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const http = require("http");
const path = require("path");
const { tmpDir } = require("./helpers");
const { createRelay } = require("../lib/relay");
const { createAppServer } = require("../lib/http");
const { emptyState, fileOf, normalizeUi, UI_STAMP_LIMIT } = require("../lib/store");

const createdRelays = [];
after(async () => {
  while (createdRelays.length) {
    const r = createdRelays.pop();
    try { await r.close(); } catch (_) {}
  }
});

function setup(dataDir) {
  const dir = dataDir || tmpDir("ui-state");
  const relay = createRelay({
    dataDir: dir,
    noModelCalls: true,
    resolveEngines: () => [{ id: "codex", name: "Codex", found: true, versionText: "test" }],
    artifactTimer: false,
    schedules: { timer: false },
    projectMenu: { timer: false },
  });
  createdRelays.push(relay);
  return { dir, relay };
}

const T1 = "2026-10-13T01:00:00.000Z";
const T2 = "2026-10-13T02:00:00.000Z";
const T0 = "2026-10-12T23:00:00.000Z";

test("empty state and old state files expose ui.seen / ui.dismissed objects", () => {
  assert.deepEqual(emptyState().ui, { sidebarCollapsed: false, seen: {}, dismissed: {} });
  const dir = tmpDir("ui-old");
  fs.writeFileSync(fileOf(dir), JSON.stringify({ ui: { sidebarCollapsed: true }, sessions: {}, order: [] }), "utf8");
  const { relay } = setup(dir);
  assert.deepEqual(relay.snapshot().ui, { sidebarCollapsed: true, seen: {}, dismissed: {} });
});

test("setUi merges seen/dismissed: newer wins, null deletes, junk is ignored", () => {
  const { relay } = setup();
  let ui = relay.setUi({ seen: { s_a: T1, s_b: T1 }, dismissed: { "task:t1": T1 } });
  assert.deepEqual(ui.seen, { s_a: T1, s_b: T1 });
  assert.deepEqual(ui.dismissed, { "task:t1": T1 });
  assert.equal(ui.sidebarCollapsed, false);

  ui = relay.setUi({ seen: { s_a: T2, s_b: T0, s_c: "2026-10-13T03:00:00+08:00" } });
  assert.equal(ui.seen.s_a, T2, "newer timestamp replaces");
  assert.equal(ui.seen.s_b, T1, "older timestamp is ignored");
  assert.equal(ui.seen.s_c, "2026-10-12T19:00:00.000Z", "timestamps are normalized to UTC ISO");
  assert.deepEqual(ui.dismissed, { "task:t1": T1 }, "omitted maps are untouched");

  /* 与 HTTP 请求一样经 JSON.parse，才会出现自有的 "__proto__" 键 */
  const hostile = JSON.parse(JSON.stringify({ seen: { s_b: null, s_x: "not a date", s_y: 12345, ["k".repeat(201)]: T1, constructor: T1 } })
    .replace('"constructor"', `"__proto__":"${T1}","constructor"`));
  assert.equal(Object.prototype.hasOwnProperty.call(hostile.seen, "__proto__"), true);
  ui = relay.setUi(hostile);
  assert.deepEqual(Object.keys(ui.seen).sort(), ["s_a", "s_c"]);
  assert.equal(Object.prototype.hasOwnProperty.call(ui.seen, "__proto__"), false);
  assert.equal(Object.getPrototypeOf(ui.seen), Object.prototype);

  ui = relay.setUi({ sidebarCollapsed: true });
  assert.equal(ui.sidebarCollapsed, true);
  assert.deepEqual(Object.keys(ui.seen).sort(), ["s_a", "s_c"], "sidebar patch keeps seen");

  assert.throws(() => relay.setUi({ sidebarCollapsed: false, seen: "s_a" }), (err) => err.statusCode === 400);
  assert.throws(() => relay.setUi({ dismissed: [T1] }), (err) => err.statusCode === 400);
  assert.equal(relay.snapshot().ui.sidebarCollapsed, true, "a rejected patch changes nothing");
});

test("each map keeps at most 500 entries, newest first", () => {
  const { relay } = setup();
  const base = Date.parse("2026-01-01T00:00:00.000Z");
  const seen = {};
  for (let i = 0; i < UI_STAMP_LIMIT + 20; i += 1) seen[`s_${i}`] = new Date(base + i * 60_000).toISOString();
  const ui = relay.setUi({ seen });
  assert.equal(UI_STAMP_LIMIT, 500);
  assert.equal(Object.keys(ui.seen).length, 500);
  assert.equal(ui.seen.s_0, undefined, "oldest entries are dropped");
  assert.ok(ui.seen[`s_${UI_STAMP_LIMIT + 19}`]);
  assert.equal(Object.keys(normalizeUi({ dismissed: seen }).dismissed).length, 500);
});

test("ui stamps persist across restart and deleting a session drops its seen entry", async () => {
  const { dir, relay } = setup();
  const project = path.join(dir, "proj");
  fs.mkdirSync(project, { recursive: true });
  const session = relay.createSession({ project, engine: "codex" });
  relay.setUi({ seen: { [session.id]: T1, other: T1 }, dismissed: { "wf:w1": T2 } });
  await relay.close();
  const again = setup(dir).relay;
  assert.equal(again.snapshot().ui.seen[session.id], T1);
  assert.equal(again.snapshot().ui.dismissed["wf:w1"], T2);
  again.deleteSession(session.id);
  assert.equal(again.snapshot().ui.seen[session.id], undefined);
  assert.equal(again.snapshot().ui.seen.other, T1);
  await again.close();
  const reopened = setup(dir).relay;
  assert.equal(reopened.snapshot().ui.seen[session.id], undefined);
  await reopened.close();
});

function request(port, method, urlPath, body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const headers = { Host: `127.0.0.1:${port}` };
    if (payload) {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = payload.length;
    }
    const req = http.request({ hostname: "127.0.0.1", port, path: urlPath, method, headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        let json = null;
        try { json = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch (_) {}
        resolve({ status: res.statusCode, json });
      });
    });
    req.on("error", reject);
    if (payload) req.end(payload);
    else req.end();
  });
}

test("HTTP PATCH /api/ui returns the merged ui and GET /api/state includes it", async () => {
  const { relay } = setup();
  const server = createAppServer({ relay, publicDir: path.join(__dirname, "..", "public"), port: 0 });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  try {
    const first = await request(port, "PATCH", "/api/ui", { sidebarCollapsed: true, seen: { s1: T1 } });
    assert.equal(first.status, 200);
    assert.deepEqual(first.json, { sidebarCollapsed: true, seen: { s1: T1 }, dismissed: {} });
    const second = await request(port, "PATCH", "/api/ui", { dismissed: { "approval:a1": T2 } });
    assert.deepEqual(second.json, { sidebarCollapsed: true, seen: { s1: T1 }, dismissed: { "approval:a1": T2 } });
    const bad = await request(port, "PATCH", "/api/ui", { seen: ["s1"] });
    assert.equal(bad.status, 400);
    assert.ok(bad.json.error);
    const state = await request(port, "GET", "/api/state");
    assert.deepEqual(state.json.ui, { sidebarCollapsed: true, seen: { s1: T1 }, dismissed: { "approval:a1": T2 } });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await relay.close();
  }
});
