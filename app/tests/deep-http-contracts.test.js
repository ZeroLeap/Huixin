"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { createRelay } = require("../lib/relay");
const { createMemoryVault } = require("../lib/model-sources");
const { createAppServer } = require("../lib/http");

async function serverFor(t, relay) {
  const server = createAppServer({ relay, port: 0 });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  async function request(route, method = "GET", body, headers) {
    const response = await fetch(origin + route, { method, headers: { Origin: origin, "Content-Type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const text = await response.text();
    return { status: response.status, body: (response.headers.get("content-type") || "").includes("application/json") ? JSON.parse(text) : { error: text } };
  }
  return { request };
}

test("read-only storage allows cancelling a running switch, but not starting a switch or bypassing origin checks", async t => {
  const calls = [];
  const { request } = await serverFor(t, {
    _backendServices: { synthetic: true },
    assertPersistenceWritable() { throw Object.assign(Error("store failed"), { statusCode: 503, code: "STORE_DURABILITY_FAILED" }); },
    cancelSwitchExecution(id, body) {
      calls.push({ id, body });
      return { cancelled: body.operationId === "current" };
    },
  });
  const route = "/api/sessions/session-a/switch-execution";
  const body = { operationId: "current" };
  assert.equal((await request(route, "POST", body)).status, 503);
  assert.equal((await request(route + "/cancel", "POST", body, { Origin: "http://foreign.invalid" })).status, 403);
  assert.deepEqual(calls, []);
  assert.deepEqual(await request(route + "/cancel", "POST", body), { status: 200, body: { cancelled: true } });
  assert.deepEqual(calls, [{ id: "session-a", body }]);
});

test("real settings HTTP preserves opaque authentication only for the same configured search service", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mh-deep-settings-http-"));
  const scanner = { peek: () => [], scan: async () => { throw Error("NO_SCAN"); }, subscribe: () => () => {}, status: () => ({ scanning: false }), close: async () => {} };
  const vault = createMemoryVault(); vault.get = async () => { throw Error("NO_CREDENTIAL_READ"); };
  const relay = createRelay({ dataDir: path.join(root, "data"), modelSourceVault: vault, engineScanner: scanner, harnessScanner: scanner,
    resolveEngines: () => [], skillRoots: [], mcpSources: [], integrationEnv: {}, artifactTimer: false, schedules: { timer: false }, projectMenu: { timer: false },
    nativeHistory: { home: path.join(root, "home"), roots: { codex: [], grok: [], claude: [], kimi: [], kimi2: [], pi: [], dsh: [] } } });
  t.after(async () => { await relay.close(); assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir())); assert.match(path.basename(root), /^mh-deep-settings-http-/); fs.rmSync(root, { recursive: true, force: true }); });
  const { request } = await serverFor(t, relay);
  const original = { version: 1, fetch: { enabled: false }, search: { enabled: true, endpoint: "https://search.example.invalid/search", credentialRef: "synthetic-opaque-auth-reference", maxAgeSeconds: 60 } };
  assert.equal((await request("/api/settings", "PATCH", { webTools: original })).status, 200);
  const changed = { ...original, search: { enabled: true, endpoint: original.search.endpoint, maxAgeSeconds: 120 } };
  const saved = await request("/api/settings", "PATCH", { webTools: changed });
  assert.equal(saved.status, 200); assert.equal(saved.body.webTools.search.credentialRef, original.search.credentialRef);
  assert.equal(saved.body.webTools.search.maxAgeSeconds, 120);
  const moved = await request("/api/settings", "PATCH", { webTools: { ...changed, search: { ...changed.search, endpoint: "https://other.example.invalid/search" } } });
  assert.equal(moved.status, 200); assert.equal(Object.hasOwn(moved.body.webTools.search, "credentialRef"), false);
  const before = JSON.stringify(relay.store.state.settings.webTools);
  assert.equal((await request("/api/settings", "PATCH", { webTools: { version: 1, search: { enabled: true, endpoint: "https://user:private@example.invalid/search" } } })).status, 400);
  assert.equal(JSON.stringify(relay.store.state.settings.webTools), before);
});

test("revert recovery HTTP binds confirmation and version and remains available while ordinary persistence is failed", async t => {
  const seen = [], item = { taskId: "task-a", recoveryId: "recovery-a", revision: "revision-a", availableActions: ["rollback"] };
  const relay = { _backendServices: { synthetic: true },
    assertPersistenceWritable() { throw Object.assign(Error("store failed"), { statusCode: 503, code: "STORE_DURABILITY_FAILED" }); },
    persistenceHealth: () => ({ status: "failed", writable: false }),
    getRevertRecoveries: () => ({ recoveries: [item] }),
    resolveTaskRevertRecovery(id, body) {
      seen.push({ id, body });
      if (body.revision !== item.revision) throw Object.assign(Error("stale recovery"), { statusCode: 409 });
      return { resolved: true, recoveryId: item.recoveryId };
    } };
  const { request } = await serverFor(t, relay), route = "/api/tasks/task-a/revert/recover";
  assert.equal((await request("/api/revert-recoveries")).status, 200);
  assert.equal((await request("/api/revert-recoveries", "GET", undefined, { "sec-fetch-site": "cross-site" })).status, 403);
  const body = { recoveryId: item.recoveryId, revision: item.revision, action: "rollback", confirmedByUser: true };
  assert.equal((await request(route, "POST", body, { Origin: "http://foreign.invalid" })).status, 403);
  assert.equal((await request(route, "POST", { ...body, confirmedByUser: false })).status, 400);
  assert.equal((await request(route, "POST", { ...body, backupPath: "PRIVATE_PATH" })).status, 400);
  assert.deepEqual(seen, []);
  assert.equal((await request(route, "POST", { ...body, revision: "stale" })).status, 409);
  assert.equal((await request(route, "POST", body)).status, 200);
  assert.deepEqual(seen.at(-1), { id: "task-a", body });
  assert.equal((await request("/api/settings", "PATCH", { theme: "dark" })).status, 503);
});
