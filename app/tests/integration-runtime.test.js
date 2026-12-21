"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { resolveIntegrations, withDeselectedCodexServers } = require("../lib/integration-runtime");

test("unselected registry items never start and fingerprint is stable", () => {
  const registry = { servers: [{ name: "broken", command: "missing" }] };
  const result = resolveIntegrations({}, registry);
  assert.deepEqual(result.acpMcpServers, []);
  assert.equal(result.fingerprint, resolveIntegrations({}, registry).fingerprint);
  assert.throws(() => resolveIntegrations({ skillNames: "all" }, registry), /数组/);
  assert.throws(() => resolveIntegrations({ mcpServerNames: ["broken"] }, registry), /旧登记/);
});
test("environment references convert separately to Codex and ACP without changing registry", () => {
  const server = { name: "secure", transport: "http", url: "https://example.test/mcp", runtimeVersion: 1, headerRefs: { Authorization: "TEST_AUTH" } };
  const registry = { servers: [server], env: { TEST_AUTH: "Bearer fixture" } };
  const result = resolveIntegrations({ mcpServerNames: ["secure"] }, registry);
  assert.equal(result.codexConfig["mcp_servers.secure"].http_headers.Authorization, "Bearer fixture");
  assert.deepEqual(result.acpMcpServers[0].headers, [{ name: "Authorization", value: "Bearer fixture" }]);
  assert.ok(!JSON.stringify(server).includes("Bearer fixture"));
  server.transport = "sse";
  assert.deepEqual(resolveIntegrations({ mcpServerNames: ["secure"] }, registry).unsupportedCodexServers, ["secure"]);
});
test("deselecting a Codex server repeats a complete entry instead of a bare enabled flag", () => {
  const previous = { command: "node", args: ["fixture.js"] };
  const config = withDeselectedCodexServers({}, ["mcp_servers.fixture", "mcp_servers.fixture.enabled"], (name) => name === "fixture" ? previous : null);
  assert.deepEqual(config["mcp_servers.fixture"], { command: "node", args: ["fixture.js"], enabled: false });
  assert.equal(Object.prototype.hasOwnProperty.call(config, "mcp_servers.fixture.enabled"), false);
  const kept = withDeselectedCodexServers({ "mcp_servers.fixture": { command: "node", args: ["fixture.js"] } }, ["mcp_servers.fixture"], () => previous);
  assert.equal(kept["mcp_servers.fixture"].enabled, undefined);
});
test("skill realpath cannot escape registered roots; contents affect fingerprint", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mh-skill-runtime-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, "root"); const skill = path.join(root, "one");
  fs.mkdirSync(skill, { recursive: true }); fs.writeFileSync(path.join(skill, "SKILL.md"), "first");
  const registry = { skills: [{ name: "one", path: skill }], roots: [{ dir: () => root }] };
  const first = resolveIntegrations({ skillNames: ["one"] }, registry);
  assert.match(first.skillContext, /first/);
  fs.writeFileSync(path.join(skill, "SKILL.md"), "second");
  assert.notEqual(first.fingerprint, resolveIntegrations({ skillNames: ["one"] }, registry).fingerprint);
  registry.roots = [{ dir: () => path.join(dir, "other") }];
  assert.throws(() => resolveIntegrations({ skillNames: ["one"] }, registry), /超出/);
});
