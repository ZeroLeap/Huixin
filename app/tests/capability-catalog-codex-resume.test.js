"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createRelay } = require("../lib/relay");
const { createMemoryVault } = require("../lib/model-sources");

test("Codex resume explicitly disables a previously selected discovered MCP after its source disappears", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mh-catalog-disconnect-"));
  const project = path.join(root, "project");
  const home = path.join(root, "home");
  fs.mkdirSync(project);
  fs.mkdirSync(home);
  const file = path.join(project, ".mcp.json");
  fs.writeFileSync(file, JSON.stringify({ mcpServers: { design: { url: "https://fixture.invalid/design" } } }));
  const params = [];
  const scanner = { peek: () => [], scanHarnessesAsync: async () => [], subscribe: () => () => {}, status: () => ({ scanning: false }), async close() {} };
  const relay = createRelay({
    dataDir: path.join(root, "data"), libraryHome: home, skillRoots: [], libraryEnv: {}, integrationEnv: {},
    mcpSources: [{ source: "claude-project", label: "Fixture", kind: "json", file: () => file }],
    modelSourceVault: createMemoryVault(), harnessScanner: scanner, resolveEngines: () => [],
    artifactTimer: false, schedules: { timer: false }, projectMenu: { timer: false },
    git: { run: async () => ({ ok: false }) },
    nativeHistory: { home, roots: { codex: [], grok: [], claude: [], kimi: [], kimi2: [], pi: [], dsh: [] } },
    createCodex: () => ({
      async start() {}, async initialize() {},
      async threadStart(options) { params.push(options); return { thread: { id: "synthetic-thread" } }; },
      async threadResume(options) { params.push(options); return { thread: { id: options.threadId } }; },
      async runTurn() { return { text: "Fixture", status: "completed", completed: { status: "completed" }, executionEnded: true, turnId: "turn-" + params.length }; },
      async close() { return { cleanupVerified: true }; },
    }),
  });
  t.after(async () => {
    await relay.close();
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    assert.match(path.basename(root), /^mh-catalog-disconnect-/);
    fs.rmSync(root, { recursive: true, force: true });
  });
  relay.patchSettings({ autoCollectArtifacts: false });
  relay.createProject({ path: project });
  const session = relay.createSession({ project, engine: "codex", executionMode: "read-only" });
  const view = await relay.prepareCapabilityCatalog({ sessionId: session.id, engine: "codex" });
  const item = view.mcp.find(row => row.displayName === "design");
  assert.ok(item?.available);
  assert.equal(relay.listMcp().servers.some(row => row.name === "design"), false);
  await relay.send(session.id, "Read fixture", { mcpServerNames: [item.name] });
  assert.deepEqual(params[0].config["mcp_servers.design"], { url: "https://fixture.invalid/design" });
  fs.unlinkSync(file);
  await relay.send(session.id, "Use only the saved result", { mcpServerNames: [] });
  assert.equal(params[1].threadId, "synthetic-thread");
  const disabled = params[1].config["mcp_servers.design"];
  assert.equal(disabled.enabled, false);
  assert.equal(disabled.command, process.execPath);
  assert.equal(disabled.url, undefined);
});
