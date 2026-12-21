"use strict";
// Registry/control-plane contracts only; installed CLI acceptance is recorded separately.
const { test } = require("node:test"), assert = require("node:assert/strict");
const { createEngineRegistry } = require("../lib/engines");
const { CATALOG, readLocalAuth } = require("../lib/harnesses");
const { DshAcpAdapter } = require("../../probes/adapters/dsh-acp");
function registry(t, createGrok) {
  const row = { id: "dsh", name: "DSH", protocol: "acp", found: true, command: process.execPath };
  const scanner = { peek: () => [], isFile: async () => true, close: async () => {}, status: () => ({ scanning: false }) };
  const r = createEngineRegistry({ getConnections: () => ({ dsh: { ...row, enabled: true, args: ["--profile", "acp"] } }),
    getHarnessScanner: () => ({ peek: () => [row] }), engineScanner: scanner, ...(createGrok ? { createGrok } : {}) });
  t.after(async () => { await r.closeTemporaryAdapters(); await r.closeEngineDiscovery(); });
  return r;
}
test("DSH catalog declares ACP profile and unknown provider authentication without reading credentials", () => {
  const row = CATALOG.find(item => item.id === "dsh");
  assert.deepEqual(row.args, ["--profile", "acp"]); assert.equal(row.protocol, "acp"); assert.equal(row.loginCmd, null);
  assert.equal(readLocalAuth("dsh").status, "unknown");
});
test("DSH registry constructs its real adapter with native mode and preserves other engine mode boundaries", async t => {
  const r = registry(t), adapter = r.create("dsh", { cwd: process.cwd() });
  assert.ok(adapter instanceof DshAcpAdapter); assert.equal(adapter.executionMode, "native");
  assert.deepEqual(adapter.argv(), ["--profile", "acp"]);
  assert.deepEqual(r.list().find(item => item.id === "dsh").capabilities.executionModes, ["native"]);
  assert.throws(() => r.create("dsh", { executionMode: "full" }), error => error.statusCode === 400);
  await assert.rejects(r.createAsync("dsh", { executionMode: "read-only" }), error => error.statusCode === 400);
});
test("DSH metadata directory uses native control mode, exact opaque model values and retains failed native close handles", async t => {
  const opaque = '["synthetic-provider","synthetic-model"]'; let captured, failClose = true, prompts = 0;
  const r = registry(t, options => { captured = options; return {
    start: async () => {}, initialize: async function () { this.initializeResult = { protocolVersion: 1, authMethods: [] }; },
    authenticate: async () => { throw Error("DIRECTORY_MUST_NOT_AUTHENTICATE"); },
    agentCapabilities: () => ({ sessionCapabilities: { resume: {}, close: {}, list: {} } }),
    sessionNew: async () => ({ sessionId: "synthetic", configOptions: [{ id: "model", category: "model", type: "select", currentValue: opaque, options: [{ value: opaque, name: "Synthetic" }] }] }),
    sessionPrompt: async () => { prompts++; throw Error("NO_INFERENCE"); },
    close: async () => ({ exited: true, processExitConfirmed: true, nativeSessionsClosed: !failClose }),
  }; });
  const first = await r.models("dsh", { project: process.cwd(), force: true });
  assert.equal(first.error.code, "MODEL_DISCOVERY_CLEANUP_FAILED");
  assert.equal(r.temporaryAdapterStatus().remaining, 1);
  failClose = false; await r.retryTemporaryAdapterCleanup();
  assert.equal(r.temporaryAdapterStatus().remaining, 0);
  const result = await r.models("dsh", { project: process.cwd(), force: true });
  assert.equal(captured.executionMode, "native"); assert.equal(captured.metadataOnly, true);
  assert.equal(result.models[0].id, opaque); assert.equal(result.authValidated, false);
  assert.equal(result.capabilities.resume, true); assert.equal(result.capabilities.loadSession, false);
  assert.equal(result.capabilities.fsRead, false); assert.equal(result.capabilities.fsWrite, false);
  assert.equal(prompts, 0);
});
