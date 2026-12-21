"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs/promises"), os = require("node:os"), path = require("node:path");
const { createRelay } = require("../lib/relay");
const { createAppServer } = require("../lib/http");
test("search-only native activation preserves independent fetch policy and clears service credentials", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mh-native-settings-"));
  const scanner = { peek: () => [], scan: async () => [], subscribe: () => () => {}, status: () => ({ scanning: false }), close: async () => {} };
  const relay = createRelay({ dataDir: root, artifactTimer: false, schedules: { timer: false }, projectMenu: { timer: false },
    engineScanner: scanner, harnessScanner: scanner, skillRoots: [], mcpSources: [], integrationEnv: {}, libraryHome: path.join(root, "empty-home"),
    nativeHistory: { home: path.join(root, "empty-home"), roots: { codex: [], grok: [], claude: [], kimi: [], kimi2: [], pi: [], dsh: [] } },
    git: { run: async () => ({ ok: false, stderr: "synthetic" }) } });
  t.after(async () => { await relay.close(); assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir())); assert.match(path.basename(root), /^mh-native-settings-/); await fs.rm(root, { recursive: true, force: true }); });
  const fetchPolicy = { enabled: true, allowedDomains: ["example.test"], maxAgeSeconds: 123 };
  relay.patchSettings({ webTools: { fetch: fetchPolicy, search: { enabled: false, driver: "searxng", endpoint: "https://synthetic.invalid/search", credentialRef: "synthetic-reference" } } });
  relay.patchSettings({ webTools: { search: { enabled: true, driver: "native_auto" } } });
  assert.deepEqual(relay.store.state.settings.webTools.fetch, fetchPolicy);
  assert.equal(relay.store.state.settings.webTools.search.enabled, true);
  assert.equal(relay.store.state.settings.webTools.search.driver, "native_auto");
  assert.equal(Object.hasOwn(relay.store.state.settings.webTools.search, "credentialRef"), false);
  assert.equal(Object.hasOwn(relay.store.state.settings.webTools.search, "endpoint"), false);
  const searchPolicy = structuredClone(relay.store.state.settings.webTools.search);
  relay.patchSettings({ webTools: { fetch: { enabled: false } } });
  assert.deepEqual(relay.store.state.settings.webTools.search, searchPolicy);
  const server = createAppServer({ relay, port: 0 });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const origin = "http://127.0.0.1:" + server.address().port;
  const response = await fetch(origin + "/api/web-tools/configuration");
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { version: 1, search: { enabled: true, driver: "native_auto" }, fetch: { enabled: false } });
  assert.equal((await fetch(origin + "/api/web-tools/configuration", { headers: { Origin: "https://foreign.invalid" } })).status, 403);
  assert.equal((await fetch(origin + "/api/web-tools/configuration?all=1")).status, 400);
});
