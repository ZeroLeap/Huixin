"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createRelay } = require("../lib/relay");
const { createAppServer } = require("../lib/http");
const { createModelSources } = require("../lib/model-sources");

test("source routes enforce browser origin, retain credentials privately and guard active bindings", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mh-source-http-"));
  const secrets = new Map();
  const vault = { storage: "memory", async has(id) { return secrets.has(id); }, async set(id, value) { secrets.set(id, value); }, async get(id) { return secrets.get(id) || null; }, async remove(id) { secrets.delete(id); } };
  const relay = createRelay({ dataDir: dir, noModelCalls: true, modelSourceVault: vault, skillRoots: [], mcpSources: [],
    schedules: { timer: false }, harnessScanner: { peek: () => [], scanHarnessesAsync: async () => [],
      status: () => ({ scanning: false }), subscribe: () => () => {}, async close() {} } });
  const server = createAppServer({ relay, publicDir: dir, port: 0 });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await relay.close();
    assert.equal(path.dirname(path.resolve(dir)), path.resolve(os.tmpdir())); assert.ok(path.basename(dir).startsWith("mh-source-http-"));
    fs.rmSync(dir, { recursive: true });
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const call = (route, method = "GET", body, requestOrigin = origin) => fetch(origin + route, {
    method, headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(requestOrigin ? { origin: requestOrigin } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const secret = "synthetic-source-secret-unique";
  let discoveries = 0;
  const catalogManager = createModelSources({ dataDir: dir, vault, fetchImpl: async (url, options) => {
    discoveries++; assert.equal(url, "https://example.invalid/v1/models");
    assert.equal(options.headers.authorization, "Bearer " + secret);
    return Response.json({ data: [{ id: "catalog-model", name: "Catalog model", secret }] });
  } });
  relay.modelSources.discover = body => catalogManager.discover(body);
  const discoveryBody = { baseUrl: "https://example.invalid/v1", api: "openai-completions", credential: secret };
  assert.equal((await call("/api/model-sources/discover", "POST", discoveryBody, null)).status, 403);
  assert.equal((await call("/api/model-sources/discover", "POST", discoveryBody, "https://foreign.invalid")).status, 403);
  assert.equal(discoveries, 0);
  const discovered = await call("/api/model-sources/discover", "POST", discoveryBody);
  assert.equal(discovered.status, 200);
  assert.deepEqual(await discovered.json(), { models: [{ id: "catalog-model", name: "Catalog model" }], catalogOnly: true });
  assert.equal(discoveries, 1);
  assert.deepEqual(await relay.modelSources.list(), []);
  await catalogManager.close();
  const sourceBody = { name: "Local test", kind: "openai-compatible", api: "openai-completions", executionTopology: "unknown",
    baseUrl: "http://127.0.0.1:12345/v1", models: [{ id: "test-model", name: "Test model" }], credential: secret };
  assert.equal((await call("/api/model-sources", "POST", sourceBody, null)).status, 403);
  assert.equal((await call("/api/model-sources", "POST", sourceBody, "http://127.0.0.1:1")).status, 403);
  const saved = await call("/api/model-sources", "POST", sourceBody);
  assert.equal(saved.status, 200); const savedText = await saved.text(); assert.ok(!savedText.includes(secret));
  const source = JSON.parse(savedText).source; assert.ok(source.id); assert.equal(source.hasCredential, true);
  const publicText = await (await call("/api/model-sources")).text(); assert.ok(!publicText.includes(secret));
  assert.equal(JSON.parse(publicText).sources.length, 1);
  const models = await call(`/api/engines/pi/models?sourceConnectionId=${source.id}`);
  assert.equal(models.status, 200); assert.ok((await models.text()).includes("test-model"));
  relay.jobs.set("guard-session", { sessionId: "guard-session", sourceConnectionId: source.id });
  assert.equal((await call(`/api/model-sources/${source.id}`, "DELETE", {})).status, 409);
  assert.equal((await call("/api/model-sources", "POST", { ...sourceBody, id: source.id })).status, 409);
  relay.jobs.delete("guard-session");
  const runtime = await (await call("/api/runtimes")).json();
  assert.ok(Array.isArray(runtime.runtimes)); assert.ok(runtime.policy);
  assert.equal((await call(`/api/model-sources/${source.id}`, "DELETE", {})).status, 200);
  assert.equal((await (await call("/api/model-sources")).json()).sources.length, 0);
  // The route must never surface arbitrary secret-bearing provider/vault errors.
  relay.modelSources.upsert = async () => { throw new Error(secret); };
  const failed = await call("/api/model-sources", "POST", sourceBody);
  assert.equal(failed.status, 500); assert.ok(!(await failed.text()).includes(secret));
});
