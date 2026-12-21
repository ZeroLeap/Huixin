"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { attachSkillsMcp, scanSkills, deleteSkill, detectMcpServers, parseTomlMcp } = require("../lib/skills-mcp");
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mh-integrations-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, "skills"); fs.mkdirSync(root);
  const roots = [{ source: "test", label: "Test", dir: () => root }];
  const config = path.join(dir, "mcp.json");
  fs.writeFileSync(config, JSON.stringify({ mcpServers: { fixture: { command: process.execPath, args: ["--version"] } } }));
  const sources = [{ source: "test", label: "Test", kind: "json", file: () => config }];
  const relay = {};
  attachSkillsMcp(relay, { dataDir: dir, skillRoots: roots, mcpSources: sources, integrationEnv: {} });
  return { dir, root, roots, sources, config, relay };
}
test("skills scan, import, resolve and deletion stay in fixture roots", (t) => {
  const f = fixture(t); const skill = path.join(f.root, "test"); fs.mkdirSync(skill);
  fs.writeFileSync(path.join(skill, "SKILL.md"), "---\nname: test\n---\nRead fixture only.");
  assert.equal(scanSkills([], f.roots).skills.length, 1);
  assert.throws(() => deleteSkill(f.dir, f.roots), /拒绝删除/);
  f.relay.importSkill({ id: "test:test" });
  assert.equal(f.relay.resolveIntegrations({ skillNames: ["test"] }).codexInput[0].path, path.join(skill, "SKILL.md"));
  assert.equal(deleteSkill(skill, f.roots).ok, true);
  assert.throws(() => f.relay.resolveIntegrations({ skillNames: ["test"] }), /不存在/);
});
test("MCP import resolves complete harmless fixtures, detects stale metadata", (t) => {
  const f = fixture(t);
  assert.equal(detectMcpServers([], f.sources).servers[0].runtimeVersion, 1);
  f.relay.importMcp({ key: "test:fixture" });
  const result = f.relay.resolveIntegrations({ mcpServerNames: ["fixture"] });
  assert.equal(result.acpMcpServers[0].command, process.execPath);
  assert.equal(result.codexConfig["mcp_servers.fixture"].command, process.execPath);
  assert.throws(() => f.relay.resolveIntegrations({ mcpServerNames: ["missing"] }), /未导入/);
});
test("sensitive imported args and URL never return or persist secret values", (t) => {
  const f = fixture(t); const secret = "SYNTHETIC_SECRET";
  fs.writeFileSync(f.config, JSON.stringify({ mcpServers: {
    args: { command: process.execPath, args: ["--api-key", secret] },
    url: { url: "https://example.test/mcp?token=" + secret },
    env: { command: process.execPath, env: { API_KEY: secret } }
  } }));
  assert.ok(!JSON.stringify(f.relay.detectMcp()).includes(secret));
  for (const name of ["args", "url", "env"]) {
    assert.ok(!JSON.stringify(f.relay.importMcp({ key: "test:" + name })).includes(secret));
    assert.throws(() => f.relay.resolveIntegrations({ mcpServerNames: [name] }), /未迁移/);
  }
  assert.ok(!fs.readFileSync(path.join(f.dir, "mcp-imported.json"), "utf8").includes(secret));
});
test("MCP manual registration stores references only and validates transport", (t) => {
  const f = fixture(t);
  f.relay.upsertMcp({ name: "private", transport: "http", url: "https://example.test/mcp", headerRefs: { Authorization: "FIXTURE_TOKEN" } });
  assert.throws(() => f.relay.resolveIntegrations({ mcpServerNames: ["private"] }), /未配置/);
  assert.throws(() => f.relay.upsertMcp({ name: "bad", transport: "stdio", command: process.execPath, env: { TOKEN: "raw" } }), /未知字段/);
  assert.throws(() => f.relay.upsertMcp({ name: "bad", transport: "stdio", command: process.execPath, args: ["--token", "raw"] }), /凭据/);
  assert.throws(() => f.relay.removeMcp("mh_browser"), /内置/);
});
test("TOML advanced and nested configuration is blocked, not silently dropped", () => {
  const parsed = parseTomlMcp('[mcp_servers.safe]\ncommand = "node"\nargs = ["--version"]\n[mcp_servers.private]\ncommand = "node"\n[mcp_servers.private.env]\nTOKEN = "SYNTHETIC_SECRET"\n');
  assert.equal(parsed.find((s) => s.name === "safe").runtimeBlocked, false);
  assert.equal(parsed.find((s) => s.name === "private").runtimeBlocked, true);
});
