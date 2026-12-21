"use strict";

// Real relay, permission cards and MCP transport. The adapter and page are
// synthetic: no browser process, native CLI, account or external site is used.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { PassThrough } = require("node:stream");
const { createRelay } = require("../lib/relay");
const { createMemoryVault } = require("../lib/model-sources");
const { runContextEvidenceStdio } = require("../lib/context-evidence-mcp");

function resourceBridge(descriptor) {
  const input = new PassThrough(), output = new PassThrough();
  const server = runContextEvidenceStdio({ input, output,
    url: descriptor.env.MH_CONTEXT_EVIDENCE_BRIDGE_URL,
    token: descriptor.env.MH_CONTEXT_EVIDENCE_BRIDGE_TOKEN });
  let id = 0;
  async function rpc(method, params = {}) {
    input.write(JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) + "\n");
    await server.drained();
    const reply = JSON.parse(output.read().toString());
    assert.equal(reply.id, id);
    assert.equal(reply.error, undefined);
    return reply.result;
  }
  return { rpc, close: server.close };
}

test("full access mode permits on-demand mh_browse without prompting while still respecting Stop and not mutating persistent MCP", { timeout: 20000 }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mh-on-demand-browser-"));
  const project = path.join(root, "project"), home = path.join(root, "empty-home");
  const rows = [{ id: "codex", found: true }];
  const scanner = { peek: () => rows, status: () => ({ scanning: false }), subscribe: () => () => {},
    async commandFor() { return "synthetic-never-executed"; }, async close() {}, async scan() { assert.fail("unexpected scan"); } };
  const url = "https://example.org/";
  const page = { url, title: "Fixture", text: "Synthetic content", elements: [] };
  const pixels = "iVBORw0KGgo" + "A".repeat(90001);
  const operations = [];
  let relay, session, bridge, first, second, afterStop;
  t.after(async () => {
    try { await relay?.close(); }
    finally {
      assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
      assert.match(path.basename(root), /^mh-on-demand-browser-/);
      await fs.rm(root, { recursive: true, force: true });
    }
  });
  await fs.mkdir(project);
  relay = createRelay({
    dataDir: path.join(root, "data"), artifactTimer: false, skillRoots: [], mcpSources: [], integrationEnv: {},
    resolveEngines: () => rows, engineScanner: scanner, harnessScanner: scanner, modelSourceVault: createMemoryVault(),
    nativeHistory: { home, env: {}, roots: { codex: [] } }, libraryHome: home,
    schedules: { timer: false }, projectMenu: { timer: false },
    createManagedBrowser() {
      operations.push("create");
      return { async navigate(address) { operations.push(address); return page; },
        async clickAt() { throw new Error("截图后视口尺寸已变化，请重新截图 private-fixture"); },
        async screenshot() { operations.push("screenshot"); return { data: pixels, mimeType: "image/png", path: "private.png", width: 640, height: 360 }; },
        async snapshot() { operations.push("snapshot"); return page; }, async close() {} };
    },
    createCodex: () => ({
      async start() {}, async initialize() {},
      async close() { await bridge?.close(); return { cleanupVerified: true }; },
      async threadStart({ config }) {
        assert.equal(config["mcp_servers.mh_browser"], undefined);
        bridge = resourceBridge(config["mcp_servers.mh_context_evidence"]);
        const hello = await bridge.rpc("initialize", { protocolVersion: "2025-06-18" });
        assert.match(hello.instructions, /mh_browse/);
        assert.match((await bridge.rpc("tools/list")).tools.find(tool => tool.name === "mh_browse").description, /right-panel browser/);
        return { thread: { id: "synthetic-thread" } };
      },
      async runTurn() {
        const job = relay.getJob(session.id);
        assert.equal(job.executionMode, "full");
        first = await bridge.rpc("tools/call", { name: "mh_browse", arguments: { op: "navigate", url } });
        assert.equal(relay.managedBrowser.state(session.id).capabilities.turnAccess, true);
        second = await bridge.rpc("tools/call", { name: "mh_browse", arguments: { op: "snapshot" } });
        const frame = await bridge.rpc("tools/call", { name: "mh_browse", arguments: { op: "screenshot" } });
        assert.equal(frame.isError, false);
        assert.deepEqual(frame.content[1], { type: "image", data: pixels, mimeType: "image/png" });
        assert.deepEqual(JSON.parse(frame.content[0].text), frame.structuredContent);
        assert.equal(frame.structuredContent.width, 640);
        assert.doesNotMatch(JSON.stringify(frame.structuredContent), /iVBOR|private.png/);
        assert.doesNotMatch(JSON.stringify(relay.managedBrowser.state(session.id)), /iVBOR/);
        const resized = await bridge.rpc("tools/call", { name: "mh_browse", arguments: { op: "clickAt", x: 100, y: 20 } });
        assert.equal(resized.isError, true);
        assert.match(resized.content[0].text, /screenshot/);
        assert.doesNotMatch(resized.content[0].text, /private-fixture/);
        // User hitting Stop still blocks further AI actions even in full mode
        await relay.managedBrowser.action(session.id, { op: "stopAI" });
        afterStop = await bridge.rpc("tools/call", { name: "mh_browse", arguments: { op: "snapshot" } });
        return { status: "completed", completed: { status: "completed" }, text: "Done", turnId: "synthetic-turn", executionEnded: true };
      },
    }),
  });
  relay.patchSettings({ autoCollectArtifacts: false });
  relay.createProject({ path: project });
  session = relay.createSession({ project, engine: "codex", executionMode: "full" });
  await relay.send(session.id, "Inspect the fixture in the browser.");
  const reply = session.messages.at(-1);
  assert.equal(reply.status, "completed", reply.error);
  assert.equal((reply.approvals || []).length, 0, "full access must not prompt for browser approval");
  assert.deepEqual(operations, ["create", url, "snapshot", "screenshot"]);
  assert.equal(first.isError, false);
  assert.equal(second.isError, false);
  assert.equal(afterStop.isError, true);
  assert.match(afterStop.content[0].text, /本轮浏览器使用未获允许/);
  relay.saveNow();
  assert.doesNotMatch(await fs.readFile(path.join(root, "data", "state.json"), "utf8"), /iVBORw0KGgoA{50}/);
  assert.deepEqual(operations, ["create", url, "snapshot", "screenshot"]);
  const state = relay.managedBrowser.state(session.id);
  assert.equal(state.capabilities.modelConfigured, false);
  assert.equal(state.capabilities.turnAccess, false);
});

for (const decision of ["allow_once", "reject"]) {
  test("unselected browser via resource MCP still requests permission in non-full mode: " + decision, { timeout: 20000 }, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "mh-on-demand-browser-"));
    const project = path.join(root, "project"), home = path.join(root, "empty-home");
    const rows = [{ id: "codex", found: true }];
    const scanner = { peek: () => rows, status: () => ({ scanning: false }), subscribe: () => () => {},
      async commandFor() { return "synthetic-never-executed"; }, async close() {}, async scan() { assert.fail("unexpected scan"); } };
    const url = "https://example.org/";
    const page = { url, title: "Fixture", text: "Synthetic content", elements: [] };
    const operations = [], approvals = [];
    let relay, session, bridge, first, second;
    t.after(async () => {
      try { await relay?.close(); }
      finally {
        assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
        assert.match(path.basename(root), /^mh-on-demand-browser-/);
        await fs.rm(root, { recursive: true, force: true });
      }
    });
    await fs.mkdir(project);
    relay = createRelay({
      dataDir: path.join(root, "data"), artifactTimer: false, skillRoots: [], mcpSources: [], integrationEnv: {},
      resolveEngines: () => rows, engineScanner: scanner, harnessScanner: scanner, modelSourceVault: createMemoryVault(),
      nativeHistory: { home, env: {}, roots: { codex: [] } }, libraryHome: home,
      schedules: { timer: false }, projectMenu: { timer: false },
      createManagedBrowser() {
        operations.push("create");
        return { async navigate(address) { operations.push(address); return page; },
          async snapshot() { operations.push("snapshot"); return page; }, async close() {} };
      },
      createCodex: () => ({
        async start() {}, async initialize() {},
        async close() { await bridge?.close(); return { cleanupVerified: true }; },
        async threadStart({ config }) {
          assert.equal(config["mcp_servers.mh_browser"], undefined);
          bridge = resourceBridge(config["mcp_servers.mh_context_evidence"]);
          await bridge.rpc("initialize", { protocolVersion: "2025-06-18" });
          const list = await bridge.rpc("tools/list");
          assert.ok(list.tools.some(tool => tool.name === "mh_browse"), "mh_browse must be discoverable without selecting an MCP");
          return { thread: { id: "synthetic-thread" } };
        },
        async runTurn({ text }) {
          const job = relay.getJob(session.id);
          assert.equal(job.executionMode, "project");
          assert.match(text, /\bmh_browse\b/, "the prompt must identify the callable fallback, not just a catalogue entry");
          const respond = setInterval(() => {
            for (const pending of job.pendingApprovals.values()) {
              approvals.push({ decisions: pending.decisions, priorOperations: operations.slice() });
              relay.respondApproval(session.id, pending.approvalId, decision);
            }
          }, 10);
          try {
            first = await bridge.rpc("tools/call", { name: "mh_browse", arguments: { op: "navigate", url } });
            assert.equal(relay.managedBrowser.state(session.id).capabilities.turnAccess, decision === "allow_once");
            if (decision === "allow_once") second = await bridge.rpc("tools/call", { name: "mh_browse", arguments: { op: "snapshot" } });
          } finally { clearInterval(respond); }
          return { status: "completed", completed: { status: "completed" }, text: "Done", turnId: "synthetic-turn", executionEnded: true };
        },
      }),
    });
    relay.patchSettings({ autoCollectArtifacts: false });
    relay.createProject({ path: project });
    session = relay.createSession({ project, engine: "codex", executionMode: "project" });
    await relay.send(session.id, "Inspect the fixture in the browser.");
    const reply = session.messages.at(-1);
    assert.equal(reply.status, "completed", reply.error);
    assert.match(reply.approvals[0].action, /浏览器/);
    assert.match(reply.approvals[0].reason, /https:\/\/example\.org/);
    assert.equal(reply.approvals[0].status, decision === "allow_once" ? "accepted" : "declined");
    assert.deepEqual(approvals, [{ decisions: ["allow_once", "reject"], priorOperations: [] }]);
    const state = relay.managedBrowser.state(session.id);
    assert.equal(state.capabilities.modelConfigured, false, "one turn must not silently enable the persistent browser MCP");
    assert.equal(state.capabilities.turnAccess, false, "the completed task cannot retain page access");
    if (decision === "reject") {
      assert.equal(first.isError, true);
      assert.match(first.content[0].text, /浏览器使用未获允许/);
      assert.deepEqual(operations, []);
      assert.equal(state.enabled, false);
    } else {
      assert.deepEqual(operations, ["create", url, "snapshot"]);
      assert.equal(state.url, url);
      for (const result of [first, second]) {
        assert.equal(result.isError, false);
        assert.equal(result.structuredContent.title, page.title);
        assert.equal(result.structuredContent.text, page.text);
        assert.equal(result.structuredContent.url, state.url);
      }
    }
  });
}
