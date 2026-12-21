"use strict";
// Synthetic persisted cache only. Run with the no-model guard; no CLI/auth/network.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { createModelsCache } = require("../lib/models-cache");

async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mh-cache-hydration-")), resources = [];
  t.after(async () => { for (const cache of resources) await cache.close();
    assert.equal(path.dirname(dir), path.resolve(os.tmpdir())); assert.match(path.basename(dir), /^mh-cache-hydration-/);
    fs.rmSync(dir, { recursive: true, force: true }); });
  const project = path.join(dir, "project-a"), other = path.join(dir, "project-b");
  let configured = "configured-a", resolved = "resolved-a", calls = 0, defaultProject = project;
  const options = { dataDir: dir, defaultProject: project, getDefaultProject: () => defaultProject, getBindingVersion: () => resolved || "scanner-cold-placeholder",
    getBindingIdentity: () => ({ configuredBindingVersion: configured, resolvedBindingVersion: resolved }),
    readModels: async id => { calls++; return { engineId: id, protocol: "acp", catalogSource: "acp-session-model-state", catalogScope: "project",
      models: [{ id: "opaque-a", name: "Synthetic A", supportedEfforts: [{ id: "high", name: "High" }], efforts: ["high"], defaultEffort: "high", rawConfig: "synthetic-private" }],
      currentModel: "opaque-a", currentEffort: "high", configOptions: "synthetic-private", complete: true, error: null }; } };
  function open() { const cache = createModelsCache(options); resources.push(cache); return cache; }
  return { dir, project, other, open, get calls() { return calls; }, set configured(v) { configured = v; }, set resolved(v) { resolved = v; }, set defaultProject(v) { defaultProject = v; } };
}

test("bootstrap waits disk and hydrates verified exact project choices without reader; public whitelist is isolated", async t => {
  const f = await fixture(t), first = f.open(); await first.discover("grok", { project: f.project }); await first.close();
  const restored = f.open(), before = f.calls, snapshot = await restored.publicSnapshot();
  assert.equal(f.calls, before); assert.equal(snapshot.defaultProject, f.project); assert.equal(snapshot.pendingCatalogs.length, 0);
  assert.equal(snapshot.catalogs.length, 1); const row = snapshot.catalogs[0];
  assert.equal(row.project, f.project); assert.equal(row.identityVerification, "verified");
  assert.equal(row.configuredBindingVersion, "configured-a"); assert.equal(row.bindingVersion, "resolved-a");
  assert.equal(row.discovery.status, "ready"); assert.deepEqual(row.models[0].efforts, ["high"]);
  assert.equal(JSON.stringify(snapshot).includes("synthetic-private"), false);
  row.models[0].efforts.push("forged"); assert.deepEqual((await restored.bootstrapCatalogs()).catalogs[0].models[0].efforts, ["high"]);
});

test("cold scanner restores only names and GET cannot read/start or mistake pending identity for ready", async t => {
  const f = await fixture(t), first = f.open(); await first.discover("grok", { project: f.project }); await first.close(); f.resolved = null;
  const restored = f.open(), before = f.calls, snapshot = await restored.publicSnapshot();
  assert.equal(snapshot.catalogs.length, 0); assert.equal(snapshot.pendingCatalogs.length, 1);
  const pending = await restored.get("grok", { project: f.project });
  assert.deepEqual(pending.models, [{ id: "opaque-a", model: "opaque-a", name: "Synthetic A" }]);
  assert.equal(pending.identityVerification, "pending"); assert.equal(pending.stale, true);
  assert.equal(pending.currentEffort, null); assert.equal(pending.currentModel, null);
  assert.deepEqual(pending.discovery, { status: "not_started", canDiscover: false, identityPending: true });
  assert.equal((await restored.discover("grok", { project: f.project })).identityVerification, "pending"); assert.equal(f.calls, before);
  assert.deepEqual((await restored.get("grok", { project: f.other })).models, []); assert.equal(f.calls, before);
  f.resolved = "resolved-a"; const verified = await restored.get("grok", { project: f.project });
  assert.equal(verified.discovery.status, "ready"); assert.deepEqual(verified.models[0].efforts, ["high"]); assert.equal(f.calls, before);
});

test("known configured or resolved changes never bootstrap old names/efforts", async t => {
  const f = await fixture(t), first = f.open(); await first.discover("grok", { project: f.project }); await first.close();
  f.resolved = "resolved-b"; const restored = f.open(); assert.deepEqual((await restored.publicSnapshot()).catalogs, []);
  f.resolved = null; f.configured = "configured-b"; assert.deepEqual((await restored.publicSnapshot()).pendingCatalogs, []);
  assert.deepEqual((await restored.get("grok", { project: f.project })).models, []); assert.equal(f.calls, 1);
});

test("runtime metadata restores exact project, with zero passive reads", async t => {
  const f = await fixture(t), first = f.open();
  await first.observeNative("grok", { models: [{ id: "runtime-b", efforts: ["low"] }], currentModel: "runtime-b", currentEffort: "low" },
    { project: f.other, source: "session/new", nativeId: "synthetic-native", bindingVersion: "resolved-a", agentVersion: "1" });
  await first.close(); const restored = f.open(); let snapshot = await restored.publicSnapshot();
  assert.equal(snapshot.catalogs[0].project, f.other); assert.deepEqual(snapshot.catalogs[0].models[0].efforts, ["low"]); assert.equal(f.calls, 0);
  f.resolved = null; snapshot = await restored.publicSnapshot(); assert.equal(snapshot.pendingCatalogs[0].project, f.other);
  assert.deepEqual(snapshot.pendingCatalogs[0].models, [{ id: "runtime-b", model: "runtime-b", name: "runtime-b" }]); assert.equal(f.calls, 0);
});

test("negative attempts restore safe failure descriptors in verified and pending identity without retry", async t => {
  const f = await fixture(t), first = f.open(); await first.discover("grok", { project: f.project }); await first.close();
  const file = path.join(f.dir, "cache/models.json"), saved = JSON.parse(fs.readFileSync(file, "utf8"));
  saved.entries = []; saved.discoveries[0].status = "auth_required";
  saved.discoveries[0].error = { code: "AUTH_REQUIRED", message: "synthetic-private-native-auth-error" };
  fs.writeFileSync(file, JSON.stringify(saved)); const restored = f.open();
  let snapshot = await restored.publicSnapshot(); assert.equal(snapshot.catalogs[0].discovery.status, "auth_required");
  assert.equal(snapshot.catalogs[0].models.length, 0); assert.equal(JSON.stringify(snapshot).includes("synthetic-private"), false);
  f.resolved = null; snapshot = await restored.publicSnapshot(); assert.equal(snapshot.catalogs.length, 0);
  assert.equal(snapshot.pendingCatalogs[0].discovery.status, "auth_required");
  assert.equal(snapshot.pendingCatalogs[0].discovery.canDiscover, false);
  assert.equal((await restored.get("grok", { project: f.project })).discovery.status, "auth_required");
  assert.equal((await restored.discover("grok", { project: f.project })).discovery.status, "auth_required"); assert.equal(f.calls, 1);
});

test("snapshot preserves canonical default scope and does not borrow another project runtime efforts", async t => {
  const f = await fixture(t), first = f.open(); await first.discover("grok", { project: f.project });
  await first.observeNative("grok", { models: [{ id: "opaque-a", efforts: ["low"] }], currentModel: "opaque-a", currentEffort: "low" },
    { project: f.other, source: "session/load", nativeId: "synthetic-other", bindingVersion: "resolved-a" });
  const snapshot = await first.publicSnapshot(); assert.equal(snapshot.catalogs.length, 2);
  assert.deepEqual(snapshot.catalogs.find(row => row.project === f.project).models[0].efforts, ["high"]);
  assert.deepEqual(snapshot.catalogs.find(row => row.project === f.other).models[0].efforts, ["low"]);
  assert.deepEqual((await first.get("grok")).models[0].efforts, ["high"]); assert.equal(f.calls, 1);
});

test("runtime default project changes select only the new omitted scope without reading or borrowing old efforts", async t => {
  const f = await fixture(t), cache = f.open(); await cache.discover("grok", { project: f.project });
  await cache.observeNative("grok", { models: [{ id: "opaque-a", efforts: ["low"] }], currentModel: "opaque-a", currentEffort: "low" },
    { project: f.other, source: "session/load", nativeId: "synthetic-new-default", bindingVersion: "resolved-a" });
  assert.deepEqual((await cache.get("grok")).models[0].efforts, ["high"]);
  f.defaultProject = f.other;
  assert.deepEqual((await cache.get("grok")).models[0].efforts, ["low"]);
  assert.deepEqual((await cache.get("grok", { project: f.project })).models[0].efforts, ["high"]);
  assert.equal((await cache.publicSnapshot()).defaultProject, f.other); assert.equal(f.calls, 1);
  f.defaultProject = undefined;
  assert.equal((await cache.publicSnapshot()).defaultProject, path.resolve(os.homedir())); assert.equal(f.calls, 1);
});

test("persisted hidden models stay absent from verified and pending public snapshots", async t => {
  const f = await fixture(t), first = f.open(); await first.discover("grok", { project: f.project }); await first.close();
  const file = path.join(f.dir, "cache/models.json"), saved = JSON.parse(fs.readFileSync(file, "utf8"));
  saved.entries[0].data.models.push({ id: "hidden-synthetic", name: "Hidden model", hidden: true, efforts: ["private-choice"] });
  fs.writeFileSync(file, JSON.stringify(saved)); const restored = f.open();
  assert.deepEqual((await restored.publicSnapshot()).catalogs[0].models.map(row => row.id), ["opaque-a"]);
  f.resolved = null;
  assert.deepEqual((await restored.publicSnapshot()).pendingCatalogs[0].models.map(row => row.id), ["opaque-a"]);
  assert.deepEqual((await restored.get("grok", { project: f.project })).models.map(row => row.id), ["opaque-a"]);
  assert.equal(f.calls, 1);
});

test("legacy rows cannot be exposed under unknown identity, but verified backfill survives next cold restart", async t => {
  const f = await fixture(t), first = f.open(); await first.discover("grok", { project: f.project }); await first.close();
  const file = path.join(f.dir, "cache/models.json"), saved = JSON.parse(fs.readFileSync(file, "utf8"));
  for (const row of [...saved.entries, ...saved.runtimeEntries, ...saved.discoveries]) delete row.configuredBindingVersion;
  fs.writeFileSync(file, JSON.stringify(saved)); f.resolved = null; const restored = f.open();
  assert.equal((await restored.publicSnapshot()).pendingCatalogs.length, 0);
  f.resolved = "resolved-a"; assert.equal((await restored.publicSnapshot()).catalogs.length, 1); await restored.close();
  f.resolved = null; assert.equal((await f.open().publicSnapshot()).pendingCatalogs.length, 1); assert.equal(f.calls, 1);
});
