"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { createRelay } = require("../lib/relay");
const { createMemoryVault } = require("../lib/model-sources");
async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mh-browser-runtime-")), browsers = [];
  const scanner = { peek: () => [], scan: async () => { throw Error("NO_SCAN"); }, subscribe: () => () => {}, status: () => ({ scanning: false }), close: async () => {} };
  const relay = createRelay({ dataDir: path.join(root, "data"), engineScanner: scanner, harnessScanner: scanner, modelSourceVault: createMemoryVault(),
    resolveEngines: () => [], skillRoots: [], mcpSources: [], integrationEnv: {}, artifactTimer: false, schedules: { timer: false }, projectMenu: { timer: false },
    nativeHistory: { home: path.join(root, "home"), roots: { codex: [], grok: [], claude: [], kimi: [], kimi2: [], pi: [], dsh: [] } },
    createManagedBrowser() { const browser = { closes: 0, async close() { browser.closes++; } }; browsers.push(browser); return browser; },
    createCodex: () => { throw Error("NO_NATIVE_PROCESS"); } });
  const session = relay.createSession({ project: root, engine: "codex", executionMode: "read-only" });
  t.after(async () => {
    // Failed native handles are deliberately retained by the tested method.
    for (const runtime of relay.runtimes.values()) runtime.adapter.close = async () => {};
    await relay.close();
    const resolved = path.resolve(root); assert.equal(path.dirname(resolved), path.resolve(os.tmpdir())); assert.match(path.basename(resolved), /^mh-browser-runtime-/);
    fs.rmSync(resolved, { recursive: true, force: true });
  });
  await relay.managedBrowser.prepare(session.id, "codex", { mcpServerNames: ["mh_browser"] });
  return { relay, session, browsers, generation: relay.managedBrowser.state(session.id).generation };
}

test("healthy native runtime release retains the conversation page for the next turn", async t => {
  const f = await fixture(t);
  f.relay.runtimes.set(f.session.id, { adapter: { async close() {} }, browserGeneration: f.generation });
  await f.relay._closeRuntime(f.session.id);
  assert.equal(f.relay.managedBrowser.state(f.session.id).generation, f.generation);
  assert.equal(f.relay.managedBrowser.state(f.session.id).enabled, true);
  assert.equal(f.browsers[0].closes, 0);
});

test("unconfirmed native cleanup revokes only its own browser capability and remains retryable", async t => {
  const f = await fixture(t); let attempts = 0;
  f.relay.runtimes.set(f.session.id, { adapter: { async close() { if (++attempts === 1) throw Error("SYNTHETIC_CLOSE_FAILURE"); } }, browserGeneration: f.generation });
  await assert.rejects(f.relay._closeRuntime(f.session.id), /SYNTHETIC_CLOSE_FAILURE/);
  assert.equal(f.relay.managedBrowser.state(f.session.id).status, "closed");
  assert.equal(f.relay.managedBrowser.integration(f.session.id, "codex"), null);
  assert.equal(f.browsers[0].closes, 1); assert.equal(f.relay.runtimes.has(f.session.id), true);
  await f.relay._closeRuntime(f.session.id); assert.equal(attempts, 2);
});

test("failure releasing an old native runtime cannot close the user's explicitly reopened page", async t => {
  const f = await fixture(t);
  await f.relay.managedBrowser.closeSession(f.session.id);
  await f.relay.managedBrowser.action(f.session.id, { op: "enable", args: {} });
  const current = f.relay.managedBrowser.state(f.session.id).generation;
  assert.notEqual(current, f.generation);
  f.relay.runtimes.set(f.session.id, { adapter: { async close() { throw Error("OLD_RUNTIME_FAILURE"); } }, browserGeneration: f.generation });
  await assert.rejects(f.relay._closeRuntime(f.session.id), /OLD_RUNTIME_FAILURE/);
  assert.equal(f.relay.managedBrowser.state(f.session.id).generation, current);
  assert.equal(f.relay.managedBrowser.state(f.session.id).enabled, true);
  assert.equal(f.browsers[1].closes, 0);
});

test("a native root exit with unobserved descendants invalidates browser access instead of claiming full cleanup", async t => {
  const f = await fixture(t);
  f.relay.runtimes.set(f.session.id, { adapter: { async close() { return { rootProcessExitConfirmed: true,
    processTree: { terminalUnobservedExit: true, coverageIncomplete: true, observedReleased: false } }; } }, browserGeneration: f.generation });
  const result = await f.relay._closeRuntime(f.session.id);
  assert.equal(result.cleanupVerified, false); assert.equal(f.relay.managedBrowser.state(f.session.id).status, "closed");
});

test("stop during asynchronous browser preparation prevents later native creation", async t => {
  const f = await fixture(t); let release, prepared = false, nativeStarts = 0;
  f.relay.managedBrowser.prepare = async () => { prepared = true; await new Promise(resolve => { release = resolve; }); };
  f.relay._createAdapter = async () => { nativeStarts++; throw Error("UNEXPECTED_NATIVE_START"); };
  const pending = f.relay.send(f.session.id, "synthetic input");
  for (let i = 0; i < 100 && !prepared; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(prepared, true);
  await f.relay.stop(f.session.id); release();
  await assert.rejects(pending, err => err.code === "PREPARATION_CANCELLED"); assert.equal(nativeStarts, 0);
});
