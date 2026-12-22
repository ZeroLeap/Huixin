"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");

const {
  attachMhResourceFiles,
  huixinUserRoot,
  huixinProjectRoot,
  mhUserRoot,
  mhProjectRoot,
} = require("../lib/mh-resource-files");
const {
  discoverRoots,
  discoverMcpSources,
  isEngineCatalogSource,
} = require("../lib/library-sources");
const { attachSkillsMcp } = require("../lib/skills-mcp");
const { attachBackendServices } = require("../lib/backend-services");
const { createAppServer } = require("../lib/http");
const { createExtensionsHost } = require("../lib/extensions-host");
const { createRelay } = require("../lib/relay");
const {
  BUILTIN_ITEMS,
  ALLOWED_MANIFEST_HOSTS,
  validateManifestUrl,
  validateManifestPayload,
  createPluginMarket,
} = require("../lib/plugin-market");
const { createLibraryWatcher } = require("../lib/library-watcher");

function makeTempDir(t, prefix = "huixin-market-watch-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeSkillFile(skillsRoot, id, description = "Test skill description", body = "Follow steps carefully.") {
  const target = path.join(skillsRoot, id);
  fs.mkdirSync(target, { recursive: true });
  const md = `---\nname: ${id}\ndescription: ${description}\n---\n\n# ${id}\n\n${body}\n`;
  fs.writeFileSync(path.join(target, "SKILL.md"), md, "utf8");
  return target;
}

test(".huixin is the primary resource root with silent .mh backward compatibility and .huixin priority", async t => {
  const home = makeTempDir(t, "huixin-home-");
  const project = path.join(home, "workspace-demo");
  fs.mkdirSync(project, { recursive: true });

  assert.equal(huixinUserRoot({ libraryHome: home }), path.join(home, ".huixin"));
  assert.equal(huixinProjectRoot(project), path.join(project, ".huixin"));
  assert.equal(mhUserRoot({ libraryHome: home }), path.join(home, ".mh"));
  assert.equal(mhProjectRoot(project), path.join(project, ".mh"));

  // Pre-seed legacy .mh files in both user and project scopes
  fs.mkdirSync(path.join(home, ".mh", "prompts"), { recursive: true });
  fs.writeFileSync(path.join(home, ".mh", "prompts", "legacy-only.md"), "# Legacy Only", "utf8");
  fs.writeFileSync(path.join(home, ".mh", "prompts", "shared.md"), "# From legacy .mh", "utf8");

  fs.mkdirSync(path.join(project, ".mh", "skills", "legacy-skill"), { recursive: true });
  fs.writeFileSync(
    path.join(project, ".mh", "skills", "legacy-skill", "SKILL.md"),
    "---\nname: legacy-skill\ndescription: legacy project skill\n---\nOld instructions\n",
    "utf8"
  );

  const relay = {
    listProjects: () => ({ projects: [{ id: "p1", path: project }] }),
    invalidateCapabilityCatalog() {},
  };
  attachMhResourceFiles(relay, { libraryHome: home });

  // Creating new resources writes to ~/.huixin and <project>/.huixin
  const createdUser = relay.writeMhResource({
    scope: "user",
    kind: "prompts",
    name: "shared",
    content: "# From primary .huixin",
    expectedRevision: null,
  });
  assert.equal(createdUser.item.path, path.join(home, ".huixin", "prompts", "shared.md"));
  assert.equal(fs.existsSync(path.join(home, ".huixin", "prompts", "shared.md")), true);

  const createdProj = relay.writeMhResource({
    scope: "project",
    projectId: "p1",
    kind: "skills",
    name: "fresh-skill",
    content: "---\nname: fresh-skill\ndescription: fresh huixin skill\n---\nNew skill body\n",
    expectedRevision: null,
  });
  assert.equal(createdProj.item.path, path.join(fs.realpathSync(project), ".huixin", "skills", "fresh-skill", "SKILL.md"));

  // Listing merges .huixin + .mh, with .huixin winning on duplicate names
  const userList = relay.listMhResources({ scope: "user", kind: "prompts" });
  assert.deepEqual(userList.items.map(i => i.name), ["legacy-only", "shared"]);
  assert.equal(userList.items.find(i => i.name === "shared").path, path.join(home, ".huixin", "prompts", "shared.md"));
  assert.equal(userList.items.find(i => i.name === "legacy-only").path, path.join(home, ".mh", "prompts", "legacy-only.md"));

  // Reading returns .huixin over .mh for duplicate names, and falls back to .mh for legacy-only
  assert.equal(relay.readMhResource({ scope: "user", kind: "prompts", name: "shared" }).item.content, "# From primary .huixin");
  const legacyRead = relay.readMhResource({ scope: "user", kind: "prompts", name: "legacy-only" });
  assert.equal(legacyRead.item.content, "# Legacy Only");

  // Editing an existing legacy-only .mh file with matching revision works smoothly
  const legacyUpdated = relay.writeMhResource({
    scope: "user",
    kind: "prompts",
    name: "legacy-only",
    content: "# Legacy Updated",
    expectedRevision: legacyRead.item.revision,
  });
  assert.equal(legacyUpdated.item.content, "# Legacy Updated");
  assert.equal(relay.readMhResource({ scope: "user", kind: "prompts", name: "legacy-only" }).item.content, "# Legacy Updated");

  // Library source discovery includes huixin + huixin-project AND keeps mh + mh-project compat
  const roots = discoverRoots({ libraryHome: home }, [{ cwd: project }]);
  const huixinRoot = roots.find(r => r.source === "huixin");
  const mhRoot = roots.find(r => r.source === "mh");
  const huixinProjRoot = roots.find(r => r.source === "huixin-project");
  const mhProjRoot = roots.find(r => r.source === "mh-project");
  assert.ok(huixinRoot && huixinRoot.label === "彗心用户技能");
  assert.ok(mhRoot && mhRoot.label.includes("旧 .mh 兼容"));
  assert.ok(huixinProjRoot && huixinProjRoot.label === "彗心项目技能");
  assert.ok(mhProjRoot && mhProjRoot.label.includes("旧 .mh 兼容"));
  assert.equal(isEngineCatalogSource("huixin", "codex"), true);
  assert.equal(isEngineCatalogSource("huixin-project", "claude"), true);

  const mcpSources = discoverMcpSources({ libraryHome: home }, [{ cwd: project }]);
  assert.ok(mcpSources.some(s => s.source === "huixin" && s.file().endsWith(path.join(".huixin", "mcp.json"))));
  assert.ok(mcpSources.some(s => s.source === "huixin-project" && s.file().endsWith(path.join(".huixin", "mcp.json"))));

  // Capability catalog worker merges .huixin/mcp aliases over .mh/mcp aliases
  const capRelay = {
    listProjects: () => ({ projects: [{ id: "p1", path: project }] }),
  };
  attachSkillsMcp(capRelay, { dataDir: path.join(home, "cap-data"), libraryHome: home, integrationEnv: {} });
  capRelay.upsertMcp({ name: "srv_new", transport: "http", url: "https://new.example.invalid/mcp" });
  capRelay.upsertMcp({ name: "srv_old", transport: "http", url: "https://old.example.invalid/mcp" });
  fs.mkdirSync(path.join(home, ".huixin", "mcp"), { recursive: true });
  fs.mkdirSync(path.join(home, ".mh", "mcp"), { recursive: true });
  fs.writeFileSync(path.join(home, ".huixin", "mcp", "shared-alias.json"), '{"server":"srv_new"}', "utf8");
  fs.writeFileSync(path.join(home, ".mh", "mcp", "shared-alias.json"), '{"server":"srv_old"}', "utf8");
  fs.writeFileSync(path.join(home, ".mh", "mcp", "legacy-alias.json"), '{"server":"srv_old"}', "utf8");

  const catalog = await capRelay.prepareCapabilityCatalog({ engine: "codex", project });
  const sharedAliases = catalog.mcp.filter(m => m.displayName === "shared-alias");
  assert.equal(sharedAliases.length, 1);
  assert.ok(catalog.mcp.some(m => m.displayName === "legacy-alias"));
  assert.ok(catalog.skills.some(s => s.displayName === "fresh-skill" && s.source === "huixin-project"));
  assert.ok(catalog.skills.some(s => s.displayName === "legacy-skill" && s.source === "mh-project"));
});

test("plugin market builtin catalog schema, zero Intelligent UI items, remote HTTPS whitelist and graceful fallback", async t => {
  assert.ok(BUILTIN_ITEMS.length >= 12 && BUILTIN_ITEMS.length <= 16, `expected 12..16 items, got ${BUILTIN_ITEMS.length}`);
  const kinds = new Set(BUILTIN_ITEMS.map(item => item.kind));
  assert.deepEqual([...kinds].sort(), ["mcp", "skill", "web-ext"]);

  // Strictly no Intelligent UI widget plugins
  for (const item of BUILTIN_ITEMS) {
    assert.ok(["dev", "office", "design"].includes(item.category), `unexpected category ${item.category} on ${item.id}`);
    assert.doesNotMatch(`${item.id} ${item.name} ${item.summary}`, /intelligent.?ui|交互组件插件/i);
  }

  // URL whitelist checks
  for (const host of ALLOWED_MANIFEST_HOSTS) {
    assert.equal(validateManifestUrl(`https://${host}/ZeroLeap/Huixin/main/catalog.json`).valid, true);
  }
  for (const badUrl of [
    "http://raw.githubusercontent.com/a/b/catalog.json",
    "https://raw.githubusercontent.com:8443/a/b/catalog.json",
    "https://evil.example.com/catalog.json",
    "https://" + ["synthetic", "cred"].join(":") + "@raw.githubusercontent.com/a/b/catalog.json",
    "file:///etc/passwd",
    "javascript:alert(1)",
  ]) {
    assert.equal(validateManifestUrl(badUrl).valid, false, `must reject ${badUrl}`);
  }

  // Whitelist rejection makes zero network calls and falls back cleanly to builtin
  let networkCalls = 0;
  const blockedMarket = createPluginMarket({
    manifestUrl: "https://untrusted.example.com/catalog.json",
    httpRequest: async () => {
      networkCalls += 1;
      return { status: 200, data: { items: [] } };
    },
  });
  const blockedCatalog = await blockedMarket.getCatalog({ refresh: true });
  assert.equal(networkCalls, 0);
  assert.equal(blockedCatalog.ok, true);
  assert.equal(blockedCatalog.source, "builtin");
  assert.ok(blockedCatalog.offlineReason && blockedCatalog.offlineReason.includes("白名单"));
  assert.equal(blockedCatalog.items.length, BUILTIN_ITEMS.length);

  // Verify every locked contract field is present
  const requiredFields = [
    "id", "kind", "name", "publisher", "category", "summary", "description",
    "version", "homepage", "tags", "trust", "permissions", "installTarget",
    "installed", "installedSource", "mcpPreview", "webPreview",
  ];
  for (const item of blockedCatalog.items) {
    for (const field of requiredFields) {
      assert.ok(Object.hasOwn(item, field), `missing field ${field} on ${item.id}`);
    }
  }

  // Remote manifest rejecting plaintext secrets or invalid kind
  const badSecretPayload = validateManifestPayload({
    items: [{
      id: "bad-mcp",
      kind: "mcp",
      name: "Bad MCP",
      publisher: "Test",
      category: "dev",
      summary: "Leaks secret",
      version: "1.0.0",
      trust: "curated",
      mcpConfig: {
        name: "bad",
        transport: "http",
        url: "https://api.example.com/mcp",
        headers: { Authorization: "Bearer " + "fixture_secret_token_value" },
      },
    }],
  });
  assert.equal(badSecretPayload.valid, false);

  const badKindPayload = validateManifestPayload({
    items: [{
      id: "ui-widget",
      kind: "intelligent-ui",
      name: "Widget",
      publisher: "Test",
      category: "dev",
      summary: "Forbidden",
      version: "1.0.0",
      trust: "curated",
    }],
  });
  assert.equal(badKindPayload.valid, false);

  // Remote valid manifest succeeds, caches, and offline error falls back gracefully
  let fetchCount = 0;
  let shouldFail = false;
  const remoteMarket = createPluginMarket({
    manifestUrl: "https://raw.githubusercontent.com/ZeroLeap/Huixin/main/market/catalog.json",
    httpRequest: async (req) => {
      fetchCount += 1;
      assert.equal(req.timeoutMs, 5000);
      assert.equal(req.maxBytes, 512 * 1024);
      if (shouldFail) throw Object.assign(new Error("timeout"), { code: "TIMEOUT" });
      return {
        status: 200,
        data: {
          updatedAt: "2026-07-01T00:00:00.000Z",
          items: [{
            id: "remote-helper",
            kind: "skill",
            name: "远端精选助手",
            publisher: "Huixin Remote",
            category: "dev",
            summary: "来自远端清单的测试技能",
            description: "用于验证远端白名单清单拉取与校验",
            version: "2.0.0",
            homepage: "https://github.com/ZeroLeap/Huixin",
            tags: ["remote", "test"],
            trust: "official",
            permissions: ["写入 ~/.huixin/skills/remote-helper/SKILL.md"],
            skillContent: "---\nname: remote-helper\ndescription: Remote helper skill\n---\nRemote instructions.\n",
          }],
        },
      };
    },
  });

  const remoteRes = await remoteMarket.getCatalog({ refresh: false });
  assert.equal(remoteRes.ok, true);
  assert.equal(remoteRes.source, "remote");
  assert.equal(remoteRes.offlineReason, null);
  assert.equal(remoteRes.items.length, 1);
  assert.equal(remoteRes.items[0].id, "remote-helper");
  assert.equal(fetchCount, 1);

  // Second call uses cache
  await remoteMarket.getCatalog({ refresh: false });
  assert.equal(fetchCount, 1);

  // Refresh when offline falls back gracefully to builtin
  shouldFail = true;
  const fallbackRes = await remoteMarket.getCatalog({ refresh: true });
  assert.equal(fetchCount, 2);
  assert.equal(fallbackRes.ok, true);
  assert.equal(fallbackRes.source, "builtin");
  assert.ok(fallbackRes.offlineReason && fallbackRes.offlineReason.includes("超时"));
  assert.equal(fallbackRes.items.length, BUILTIN_ITEMS.length);
});

test("HTTP end-to-end: market install/uninstall for skill, mcp, web-ext + auto-watch check-changes & SSE broadcast", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "huixin-e2e-"));
  const home = path.join(root, "home");
  const dataDir = path.join(root, "data");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });

  const relay = createRelay({
    dataDir,
    libraryHome: home,
    integrationEnv: {},
    noModelCalls: true,
    resolveEngines: () => [],
    artifactTimer: false,
    schedules: { timer: false },
    projectMenu: { timer: false },
    nativeHistory: { home, roots: { codex: [], grok: [], claude: [], kimi: [], dsh: [], pi: [] } },
    harnessScanner: { peek: () => [], subscribe: () => () => {}, status: () => ({}), async close() {} },
    libraryWatchMinIntervalMs: 0,
  });

  const extensionsHost = createExtensionsHost({
    workspaceRoot: root,
    bundledDir: path.join(root, "bundled-ext"),
    dataDir,
    antigravityPluginsDir: path.join(home, ".gemini", "config", "plugins"),
  });

  const server = createAppServer({
    relay,
    extensionsHost,
    publicDir: home,
    port: 0,
    noModelCalls: true,
    marketOptions: { offline: true },
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  let sseDestroy = null;
  t.after(async () => {
    try { sseDestroy?.(); } catch (_) {}
    server.closeAllConnections();
    if (server.listening) await new Promise(done => server.close(done));
    await extensionsHost.dispose();
    await relay.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const port = server.address().port;
  const origin = `http://127.0.0.1:${port}`;
  const call = async (route, method = "GET", body, headers = { Origin: origin }) => {
    const res = await fetch(origin + route, {
      method,
      headers: {
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...headers,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch (_) {}
    return { status: res.status, json, text };
  };

  // Same-origin & validation security checks
  assert.equal((await call("/api/market/install", "POST", { id: "code-review-pro" }, {})).status, 403);
  assert.equal((await call("/api/market/uninstall", "POST", { id: "code-review-pro" }, { Origin: "http://localhost:9999" })).status, 403);
  assert.equal((await call("/api/library/check-changes", "POST", {}, {})).status, 403);
  assert.equal((await call("/api/market/catalog?foo=1", "GET")).status, 400);
  assert.equal((await call("/api/market/catalog", "POST", {})).status, 405);
  assert.equal((await call("/api/market/install", "POST", { id: "../escape" })).status, 400);
  assert.equal((await call("/api/market/install", "POST", { id: "code-review-pro", extra: 1 })).status, 400);

  // 1) GET /api/market/catalog returns builtin items initially uninstalled
  const initCat = await call("/api/market/catalog");
  assert.equal(initCat.status, 200);
  assert.equal(initCat.json.ok, true);
  assert.equal(initCat.json.source, "builtin");
  assert.equal(initCat.json.items.length, BUILTIN_ITEMS.length);
  assert.equal(initCat.json.items.find(i => i.id === "code-review-pro").installed, false);

  // 2) Install & uninstall a Skill -> ~/.huixin/skills/code-review-pro/SKILL.md
  const installSkill = await call("/api/market/install", "POST", { id: "code-review-pro", confirm: true });
  assert.equal(installSkill.status, 200);
  assert.equal(installSkill.json.ok, true);
  assert.equal(installSkill.json.item.installed, true);
  assert.equal(installSkill.json.item.installedSource, "market");
  const skillDir = path.join(home, ".huixin", "skills", "code-review-pro");
  assert.equal(installSkill.json.installedPath, skillDir);
  assert.equal(fs.existsSync(path.join(skillDir, "SKILL.md")), true);
  assert.equal(fs.existsSync(path.join(skillDir, ".huixin-market.json")), true);

  const libAfterSkill = await call("/api/library");
  assert.ok(libAfterSkill.json.skills.groups.some(g => g.originalName === "code-review-pro" && g.available && g.source === "huixin"));

  const uninstallSkill = await call("/api/market/uninstall", "POST", { id: "code-review-pro" });
  assert.equal(uninstallSkill.status, 200);
  assert.equal(uninstallSkill.json.ok, true);
  assert.equal(fs.existsSync(skillDir), false);
  const catAfterUninstallSkill = await call("/api/market/catalog");
  assert.equal(catAfterUninstallSkill.json.items.find(i => i.id === "code-review-pro").installed, false);
  const libAfterUninstallSkill = await call("/api/library");
  assert.equal(libAfterUninstallSkill.json.skills.groups.some(g => g.originalName === "code-review-pro"), false);

  // 3) Install & uninstall an MCP server (requires confirm: true, zero plaintext secrets)
  const rejectNoConfirm = await call("/api/market/install", "POST", { id: "github-mcp" });
  assert.equal(rejectNoConfirm.status, 400);

  const installMcp = await call("/api/market/install", "POST", { id: "github-mcp", confirm: true });
  assert.equal(installMcp.status, 200);
  assert.equal(installMcp.json.ok, true);
  assert.equal(installMcp.json.mcpName, "github");
  assert.equal(installMcp.json.item.installed, true);
  const mcpStoreRaw = fs.readFileSync(path.join(dataDir, "mcp-imported.json"), "utf8");
  assert.ok(mcpStoreRaw.includes("GITHUB_MCP_AUTHORIZATION"));
  assert.ok(!mcpStoreRaw.includes("Bearer "));

  const uninstallMcp = await call("/api/market/uninstall", "POST", { id: "github-mcp" });
  assert.equal(uninstallMcp.status, 200);
  assert.equal(uninstallMcp.json.ok, true);
  const catAfterUninstallMcp = await call("/api/market/catalog");
  assert.equal(catAfterUninstallMcp.json.items.find(i => i.id === "github-mcp").installed, false);

  // 4) Install & uninstall a Web-Ext sidebar tool
  const installWeb = await call("/api/market/install", "POST", { id: "mdn-web-docs", confirm: true });
  assert.equal(installWeb.status, 200);
  assert.equal(installWeb.json.ok, true);
  assert.equal(installWeb.json.extension.id, "mdn-web-docs");
  assert.equal(installWeb.json.item.installed, true);
  assert.ok(extensionsHost.list().extensions.some(ext => ext.id === "mdn-web-docs"));

  const uninstallWeb = await call("/api/market/uninstall", "POST", { id: "mdn-web-docs" });
  assert.equal(uninstallWeb.status, 200);
  assert.equal(uninstallWeb.json.ok, true);
  assert.equal(extensionsHost.list().extensions.some(ext => ext.id === "mdn-web-docs"), false);

  // 5) External skill creation -> POST /api/library/check-changes auto-detects, syncs & broadcasts SSE library:changed
  const session = relay.createSession({ project: home, engine: "codex" });
  const receivedSse = [];
  const sseReq = await new Promise((resolve, reject) => {
    const req = http.get({ hostname: "127.0.0.1", port, path: `/api/sessions/${session.id}/events` }, (res) => {
      res.setEncoding("utf8");
      let buf = "";
      res.on("data", (chunk) => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf("\n\n")) !== -1) {
          const frame = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const evMatch = /^event:\s*(.+)$/m.exec(frame);
          const dataMatch = /^data:\s*(.+)$/m.exec(frame);
          if (evMatch && dataMatch) {
            try { receivedSse.push({ event: evMatch[1].trim(), data: JSON.parse(dataMatch[1]) }); } catch (_) {}
          }
        }
      });
      resolve({ req, res });
    });
    req.on("error", reject);
  });
  sseDestroy = () => sseReq.req.destroy();

  // Baseline already synced after previous uninstalls; immediate check sees no change
  const noChange = await call("/api/library/check-changes", "POST", {});
  assert.equal(noChange.status, 200);
  assert.equal(noChange.json.ok, true);
  assert.equal(noChange.json.changed, false);
  assert.equal(noChange.json.synced, false);

  // Externally create a brand new skill under ~/.huixin/skills/ext-auto-skill
  writeSkillFile(path.join(home, ".huixin", "skills"), "ext-auto-skill", "Externally added skill");
  // Also externally add a user MCP in ~/.huixin/mcp.json
  fs.writeFileSync(
    path.join(home, ".huixin", "mcp.json"),
    JSON.stringify({ mcpServers: { external_docs: { transport: "http", url: "https://docs.example.invalid/mcp" } } }, null, 2),
    "utf8"
  );

  const detected = await call("/api/library/check-changes", "POST", {});
  assert.equal(detected.status, 200);
  assert.equal(detected.json.ok, true);
  assert.equal(detected.json.changed, true);
  assert.equal(detected.json.synced, true);
  assert.ok(detected.json.scannedAt);
  assert.equal(detected.json.summary.skills.total, 1);

  const libAfterAuto = await call("/api/library");
  assert.ok(libAfterAuto.json.skills.groups.some(g => g.originalName === "ext-auto-skill" && g.source === "huixin"));
  assert.ok(libAfterAuto.json.mcp.groups.some(g => g.originalName === "external_docs" && g.source === "huixin"));

  // Subsequent check without changes does not resync
  const settled = await call("/api/library/check-changes", "POST", {});
  assert.equal(settled.status, 200);
  assert.equal(settled.json.changed, false);
  assert.equal(settled.json.synced, false);

  // Verify SSE library:changed frame arrived on the live event stream
  await new Promise(resolve => setTimeout(resolve, 40));
  const libEvents = receivedSse.filter(item => item.event === "library:changed");
  assert.ok(libEvents.length >= 1, `expected SSE library:changed event, saw: ${receivedSse.map(x => x.event).join(",")}`);
  assert.equal(libEvents[libEvents.length - 1].data.auto, true);
  assert.equal(libEvents[libEvents.length - 1].data.summary.skills.total, 1);

  // Reject non-directory target when installing or uninstalling a skill
  const blockedSkillPath = path.join(home, ".huixin", "skills", "sql-query-tuner");
  fs.writeFileSync(blockedSkillPath, "not a directory", "utf8");
  assert.equal((await call("/api/market/install", "POST", { id: "sql-query-tuner", confirm: true })).status, 409);
  assert.equal((await call("/api/market/uninstall", "POST", { id: "sql-query-tuner" })).status, 409);
  fs.unlinkSync(blockedSkillPath);

  // Protect hand-authored skills (without .huixin-market.json marker) from overwrite or deletion
  const manualSkillDir = writeSkillFile(path.join(home, ".huixin", "skills"), "git-release-craft", "My hand-authored skill", "Custom body");
  const customNote = path.join(manualSkillDir, "custom-notes.txt");
  fs.writeFileSync(customNote, "keep me safe", "utf8");
  assert.equal((await call("/api/market/install", "POST", { id: "git-release-craft", confirm: true })).status, 409);
  assert.equal((await call("/api/market/uninstall", "POST", { id: "git-release-craft" })).status, 409);
  assert.equal(fs.readFileSync(customNote, "utf8"), "keep me safe");
  assert.match(fs.readFileSync(path.join(manualSkillDir, "SKILL.md"), "utf8"), /Custom body/);
});

test("library watcher throttles rapid polls, avoids duplicate triggers and allows force override", async t => {
  const home = makeTempDir(t, "huixin-watcher-");
  const skillsDir = path.join(home, ".huixin", "skills");
  fs.mkdirSync(skillsDir, { recursive: true });

  let clock = 100000;
  let syncCalls = 0;
  const broadcasts = [];
  const fakeRelay = {
    _libraryOptions: {
      libraryHome: home,
      skillRoots: [{ source: "huixin", label: "彗心用户技能", dir: () => skillsDir }],
      mcpSources: [],
    },
    listLibrary: () => ({ scannedAt: "2026-06-01T00:00:00.000Z", skills: { summary: { total: syncCalls } }, mcp: { summary: { total: 0 } } }),
    syncLibrary: (body) => {
      assert.deepEqual(body, { auto: true });
      syncCalls += 1;
      return { scannedAt: `2026-06-01T00:00:0${syncCalls}.000Z`, skills: { summary: { total: syncCalls } }, mcp: { summary: { total: 0 } } };
    },
    broadcast: (event, data) => broadcasts.push({ event, data }),
  };

  const watcher = createLibraryWatcher({
    relay: fakeRelay,
    minIntervalMs: 10000,
    now: () => clock,
  });

  // Establish baseline without syncing
  watcher.refreshBaseline();

  // First check with no changes -> no sync
  const r1 = await watcher.checkForChanges();
  assert.equal(r1.changed, false);
  assert.equal(r1.synced, false);
  assert.equal(syncCalls, 0);

  // Add a skill while within throttle window -> throttled when force=false
  writeSkillFile(skillsDir, "throttled-skill", "Throttled test");
  clock += 2000;
  const r2 = await watcher.checkForChanges();
  assert.equal(r2.changed, false);
  assert.equal(r2.synced, false);
  assert.equal(syncCalls, 0);

  // Advance past minIntervalMs -> picks up the new skill, syncs once, broadcasts once
  clock += 9000;
  const r3 = await watcher.checkForChanges();
  assert.equal(r3.changed, true);
  assert.equal(r3.synced, true);
  assert.equal(syncCalls, 1);
  assert.equal(broadcasts.length, 1);
  assert.equal(broadcasts[0].event, "library:changed");

  // Force check bypasses throttle and runs sync
  clock += 100;
  const r4 = await watcher.checkForChanges({ force: true });
  assert.equal(r4.changed, false);
  assert.equal(r4.synced, true);
  assert.equal(syncCalls, 2);

  // Lightweight stat-only fingerprint executes rapidly without reading file contents
  const t0 = performance.now();
  const fp = watcher.computeFingerprint();
  const elapsedMs = performance.now() - t0;
  assert.equal(fp.length, 64);
  assert.ok(elapsedMs < 50, `fingerprint took ${elapsedMs.toFixed(2)}ms`);

  // Dedicated MCP budget ensures MCP changes are still detected even with >260 skill folders
  const manySkillsDir = path.join(home, "many-skills");
  fs.mkdirSync(manySkillsDir, { recursive: true });
  for (let i = 0; i < 270; i++) {
    fs.mkdirSync(path.join(manySkillsDir, `skill-${String(i).padStart(3, "0")}`));
  }
  const mcpFile = path.join(home, "huixin-mcp.json");
  fs.writeFileSync(mcpFile, '{"mcpServers":{}}', "utf8");
  let mcpSyncs = 0;
  const mcpWatcher = createLibraryWatcher({
    relay: {
      _libraryOptions: {
        libraryHome: home,
        skillRoots: [{ source: "huixin", label: "many", dir: () => manySkillsDir }],
        mcpSources: [{ source: "huixin", label: "mcp", kind: "json", file: () => mcpFile }],
      },
      listLibrary: () => ({ scannedAt: null, skills: { summary: { total: 0 } }, mcp: { summary: { total: mcpSyncs } } }),
      syncLibrary: () => {
        mcpSyncs += 1;
        return { scannedAt: "2026-06-01T00:00:10.000Z", skills: { summary: { total: 0 } }, mcp: { summary: { total: mcpSyncs } } };
      },
      broadcast: () => {},
    },
    minIntervalMs: 0,
  });
  mcpWatcher.refreshBaseline();
  fs.writeFileSync(mcpFile, '{"mcpServers":{"added":{"transport":"http","url":"https://a.invalid/mcp"}}}', "utf8");
  const mcpCheck = await mcpWatcher.checkForChanges();
  assert.equal(mcpCheck.changed, true);
  assert.equal(mcpCheck.synced, true);
  assert.equal(mcpSyncs, 1);
});
