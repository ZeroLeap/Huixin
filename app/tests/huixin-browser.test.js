"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { PassThrough } = require("node:stream");
const { attachSkillsMcp, collectCodexIntegrations } = require("../lib/skills-mcp");
const { attachNativeCatalogOverlay } = require("../lib/native-integration-catalog");
const { capabilityRequirements, checkCapabilityRequirements } = require("../lib/handoff");
const { createManagedBrowserManager } = require("../lib/managed-browser");
const { ManagedBrowserProxy, runManagedStdio } = require("../lib/managed-browser-mcp");
const { browseForTurn } = require("../lib/on-demand-browser");
const { redact } = require("../../probes/lib/redact");

const aliases = ["huixin_browser", "mh_browser"];
function fixture(t, servers = []) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "huixin-browser-alias-"));
  t.after(() => {
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
    assert.match(path.basename(root), /^huixin-browser-alias-/);
    fs.rmSync(root, { recursive: true, force: true });
  });
  const config = path.join(root, "test.json");
  const opts = { dataDir: root, libraryHome: root, skillRoots: [], integrationEnv: {},
    mcpSources: [{ source: "test", label: "Test", kind: "json", file: () => config }] };
  const registry = path.join(root, "mcp-imported.json");
  fs.writeFileSync(registry, JSON.stringify({ servers }));
  const relay = {};
  attachSkillsMcp(relay, opts);
  return { relay, config, registry, opts };
}

test("both browser spellings use one trusted install, transport key and preference across sync and restart", t => {
  const { relay, opts } = fixture(t, [{ builtin: true, name: "mh_browser", id: "saved", enabled: false,
    command: "stale.exe", args: ["stale.js"], envRefs: { KEY: "STALE" }, displayName: "old" }]);
  const [{ id, displayName, enabled, command, args, envRefs }] = relay.syncLibrary({}).mcp.groups;
  assert.equal(id, "saved");
  assert.equal(displayName, "彗心内置浏览器");
  assert.equal(command, process.execPath);
  assert.deepEqual(args, [require.resolve("../lib/browser-mcp")]);
  assert.equal(envRefs, undefined);
  assert.equal(enabled, false);
  for (const name of aliases) assert.throws(() => relay.resolveIntegrations({ mcpNames: [name] }), /停用/);
  relay.patchLibraryEntry("mcp", id, { enabled: true });
  const next = {};
  attachSkillsMcp(next, opts);
  assert.equal(next.listMcp().servers.length, 1);
  assert.equal(next.listMcp().servers[0].displayName, "彗心内置浏览器");
  const combined = next.resolveIntegrations({ mcpServerNames: aliases });
  assert.deepEqual(combined.mcpServerNames, ["mh_browser"]);
  assert.deepEqual(Object.keys(combined.codexConfig), ["mcp_servers.mh_browser"]);
  assert.deepEqual(combined.acpMcpServers.map(s => s.name), ["mh_browser"]);
  for (const name of aliases) {
    assert.deepEqual(next.codexServerConfig(name), combined.codexConfig["mcp_servers.mh_browser"]);
    assert.equal(next.resolveIntegrations({ mcpNames: [name] }).fingerprint, combined.fingerprint);
  }
});

test("neither reserved browser spelling may be manually registered, imported or run by discovery", async t => {
  const { relay, config } = fixture(t);
  const mcpServers = Object.fromEntries(aliases.map(name => [name, { command: process.execPath, args: ["--version"] }]));
  fs.writeFileSync(config, JSON.stringify({ mcpServers }));
  for (const name of aliases) {
    assert.throws(() => relay.upsertMcp({ name, transport: "stdio", ...mcpServers[name] }), /保留/);
    assert.throws(() => relay.importMcp({ key: "test:" + name }), /保留/);
    assert.throws(() => relay.removeMcp(name), /不能移除/);
  }
  const scope = { engine: "codex" };
  const discovered = (await relay.prepareCapabilityCatalog(scope)).mcp.filter(row => row.source === "test");
  assert.equal(discovered.length, 2);
  for (const row of discovered) {
    assert.equal(row.available, false);
    assert.throws(() => relay.resolveIntegrations({ mcpServerNames: [row.name] }, scope), /保留/);
  }
  const scanned = relay.syncLibrary({}).mcp.groups.filter(row => !row.builtin);
  assert.equal(scanned.length, 2);
  for (const row of scanned) {
    assert.ok(!aliases.includes(row.name));
    assert.equal(row.available, false);
    assert.throws(() => relay.resolveIntegrations({ mcpServerNames: [row.name] }));
  }
});

test("native CLI name claims do not earn the built-in browser label", async t => {
  const { relay } = fixture(t);
  const adapter = { mcpServerStatusList: async () => ({ data: aliases.map(name => ({ name, tools: ["read"] })) }) };
  const report = await collectCodexIntegrations(adapter, { threadId: "fixture" });
  assert.deepEqual(report.mcp.servers.map(s => s.name), aliases);
  for (const row of report.mcp.servers) assert.equal(row.displayName, "浏览器（原生会话）");
  const engine = "codex", nativeId = "fixture";
  Object.assign(relay, {
    getSession: id => ({ id, engine, nativeId }), _protocol: () => engine, getJob: () => null,
    runtimes: new Map([["a", { engine, nativeId, adapter }]]), store: { state: { connections: {} } },
    sessionIntegrations: async () => report,
  });
  attachNativeCatalogOverlay(relay);
  const scope = { sessionId: "a", engine };
  const view = await relay.prepareCapabilityCatalog(scope);
  const native = view.mcp.filter(row => row.sessionOnly);
  assert.equal(native.length, 2);
  assert.notEqual(native[0].name, native[1].name);
  for (const row of native) assert.equal(row.displayName, "浏览器（原生会话）");
  assert.equal(view.mcp.filter(row => row.displayName === "彗心内置浏览器").length, 1);
});

test("a prior external registration using the new alias is preserved and never redirects silently", t => {
  const { relay, registry } = fixture(t, [{ name: "huixin_browser", source: "mh", command: "external.exe",
    enabled: true, transport: "stdio", runtimeVersion: 1 }]);
  assert.equal(relay.isBrowserMcpEnabled(), false);
  assert.throws(() => relay.resolveIntegrations({ mcpServerNames: ["huixin_browser"] }), /冲突/);
  relay.syncLibrary({});
  assert.equal(JSON.parse(fs.readFileSync(registry, "utf8")).servers.find(s => !s.builtin).command, "external.exe");
  relay.removeMcp("huixin_browser");
  assert.equal(relay.isBrowserMcpEnabled(), true);
  assert.throws(() => relay.removeMcp("huixin_browser"), /不能移除/);
});

test("aliases cannot bypass session binding, group restrictions or a disabled managed browser", async t => {
  const { relay } = fixture(t);
  const scope = { sessionId: "a", engine: "codex" };
  const manager = relay.managedBrowser = createManagedBrowserManager({
    getSession: id => ({ id, engine: "codex" }), isMcpEnabled: relay.isBrowserMcpEnabled,
    createBrowser: () => ({ async close() {} }),
  });
  t.after(() => manager.close());
  const requirements = capabilityRequirements({ skillNames: aliases, mcpServerNames: aliases });
  assert.deepEqual(requirements, { skillNames: aliases, mcpServerNames: ["mh_browser"] });
  relay._protocol = () => "codex";
  for (const name of aliases) {
    assert.throws(() => checkCapabilityRequirements(relay, { skillNames: [], mcpServerNames: [name] }, {}), /没有绑定/);
    assert.throws(() => relay.resolveIntegrations({ mcpNames: [name] }, scope), /尚未绑定/);
  }
  const selection = { mcpServerNames: aliases };
  await manager.prepare("a", "codex", selection);
  assert.deepEqual(selection.mcpServerNames, ["mh_browser"]);
  const config = relay.resolveIntegrations({ mcpNames: ["huixin_browser"] }, scope);
  const transport = config.codexConfig["mcp_servers.mh_browser"];
  assert.deepEqual(transport.args, [require.resolve("../lib/managed-browser-mcp")]);
  assert.equal(transport.env.HUIXIN_BROWSER_BRIDGE_TOKEN, transport.env.MH_BROWSER_BRIDGE_TOKEN);
  assert.ok(!JSON.stringify(redact(config)).includes(transport.env.HUIXIN_BROWSER_BRIDGE_TOKEN));
  const id = relay.listLibrary().mcp.groups.find(row => row.builtin).id;
  const old = new ManagedBrowserProxy({ env: transport.env });
  await old.attach();
  t.after(() => old.detach());
  const before = manager.state("a");
  assert.equal(before.capabilities.modelConnected, true);
  relay.patchLibraryEntry("mcp", id, { enabled: false });
  for (const name of aliases) assert.throws(() => relay.resolveIntegrations({ mcpNames: [name] }, scope), /停用/);
  assert.deepEqual((await manager.prepare("a", "codex", {})).mcpServerNames, []);
  const after = manager.state("a");
  assert.equal(after.generation, before.generation);
  assert.equal(after.enabled, true);
  assert.equal(after.capabilities.modelConfigured, false);
  assert.equal(after.capabilities.modelConnected, false);
  assert.equal(manager.integration("a", "codex"), null);
  const job = { engine: "codex", executionMode: "read-only" };
  let approvals = 0;
  relay._waitApproval = async () => { approvals++; return "reject"; };
  await assert.rejects(browseForTurn(relay, { id: "a", engine: "codex" }, job,
    { op: "snapshot" }, null, () => ({ job })), /未获允许/);
  assert.equal(approvals, 1);
  for (const name of aliases) {
    await assert.rejects(manager.prepare("a", "codex", { mcpServerNames: [name] }), /停用/);
    assert.throws(() => relay.resolveIntegrations({ mcpNames: [name] }, scope), /尚未绑定/);
  }
  relay.patchLibraryEntry("mcp", id, { enabled: true });
  assert.deepEqual((await manager.prepare("a", "codex", {})).mcpServerNames, []);
  await manager.prepare("a", "codex", { mcpServerNames: ["huixin_browser"] });
  assert.equal(manager.state("a").generation, before.generation);
  await assert.rejects(old.snapshot(), /失效/);
});

test("a disabled plugin or closed generation during preparation receives no bridge capability", async t => {
  for (const change of ["disable", "close"]) {
    let enabled = true;
    const manager = createManagedBrowserManager({
      getSession: id => ({ id, engine: "codex" }), isMcpEnabled: () => enabled,
      createBrowser: () => ({ async close() {} }),
    });
    t.after(() => manager.close());
    const ensure = manager.ensure.bind(manager);
    manager.ensure = async (...args) => {
      const entry = await ensure(...args);
      if (change === "disable") enabled = false;
      else await manager.closeSession("a");
      return entry;
    };
    await assert.rejects(manager.prepare("a", "codex", { mcpServerNames: ["huixin_browser"] }),
      change === "disable" ? /停用/ : /变化/);
    assert.equal(manager.tokens.size, 0);
    assert.equal(manager.integration("a", "codex"), null);
    assert.equal(manager.state("a").capabilities.modelConfigured, false);
  }
});

test("managed stdio announces Huixin and a bridge never mixes credentials across prefixes", async () => {
  const old = { MH_BROWSER_BRIDGE_URL: "http://127.0.0.1:1/bridge", MH_BROWSER_BRIDGE_TOKEN: "a".repeat(64) };
  const current = { HUIXIN_BROWSER_BRIDGE_URL: "http://127.0.0.1:2/bridge", HUIXIN_BROWSER_BRIDGE_TOKEN: "b".repeat(64) };
  assert.equal(new ManagedBrowserProxy({ env: old }).url, old.MH_BROWSER_BRIDGE_URL);
  assert.equal(new ManagedBrowserProxy({ env: { ...old, ...current } }).url, current.HUIXIN_BROWSER_BRIDGE_URL);
  assert.throws(() => new ManagedBrowserProxy({ env: { ...old, HUIXIN_BROWSER_BRIDGE_URL: current.HUIXIN_BROWSER_BRIDGE_URL } }), /绑定无效/);
  const input = new PassThrough(), output = new PassThrough();
  const server = runManagedStdio({ input, output, browser: {} });
  input.write('{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}\n');
  await server.drained();
  const { result } = JSON.parse(output.read().toString("utf8"));
  assert.equal(result.serverInfo.name, "huixin-browser");
  assert.equal(result.serverInfo.title, "彗心内置浏览器");
  assert.match(result.instructions, /Huixin/);
  await server.close();
});
