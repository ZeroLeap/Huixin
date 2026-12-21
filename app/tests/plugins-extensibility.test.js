"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { attachSkillsMcp, parseJsonMcp, parseTomlMcp } = require("../lib/skills-mcp");
const { discoverRoots, discoverMcpSources } = require("../lib/library-sources");
const { createAppServer } = require("../lib/http");

async function createHttpFixture(t, extraOpts = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mh-plugins-ext-"));
  const home = path.join(root, "home");
  const dataDir = path.join(root, "data");
  const project = path.join(root, "project");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(project, { recursive: true });
  const launches = [];

  const createRelayInstance = () => {
    const relay = {
      _backendServices: {},
      listProjects: () => ({ projects: [{ cwd: project, path: project }] }),
      store: { state: { connections: {} } },
    };
    attachSkillsMcp(relay, {
      dataDir,
      libraryHome: home,
      libraryEnv: {},
      integrationEnv: { TEST_TOKEN: "synthetic-token-value", ProgramFiles: root, "ProgramFiles(x86)": root, SystemRoot: root },
      appLauncher: async (exe, args, spawnOpts) => {
        launches.push({ exe, args, ...spawnOpts });
        return { pid: 4242 };
      },
      ...extraOpts,
    });
    return relay;
  };

  let relay = createRelayInstance();
  let server = createAppServer({ relay, port: 0, publicDir: root });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));

  const restart = async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    relay = createRelayInstance();
    server = createAppServer({ relay, port: 0, publicDir: root });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  };

  t.after(async () => {
    if (server?.listening) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  const origin = () => "http://127.0.0.1:" + server.address().port;
  const call = async (route, method = "GET", body, headers) => {
    const reqHeaders = {
      ...(headers !== undefined ? headers : { Origin: origin() }),
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    };
    const res = await fetch(origin() + route, {
      method,
      headers: reqHeaders,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch (_) {}
    return { status: res.status, text, json };
  };

  return { root, home, dataDir, project, get relay() { return relay; }, launches, restart, call };
}

test("custom plugins support CRUD, hot plug/unplug, local dir & manifest import, export, persistence and runtime resolution", async (t) => {
  const f = await createHttpFixture(t);

  // Same-origin enforcement
  assert.equal((await f.call("/api/custom-plugins", "POST", { name: "blocked" }, {})).status, 403);

  // Create custom plugin
  const created = await f.call("/api/custom-plugins", "POST", {
    name: "code-auditor",
    displayName: "代码审计助手",
    description: "自动检查安全与性能问题",
    category: "dev",
    icon: "🛡️",
    tags: ["安全", "审计"],
    instructions: "Always inspect input validation, SQL queries, and auth boundaries.",
    commands: [{ name: "audit", description: "执行安全审计", prompt: "Run full security audit" }],
    endpoints: [{ label: "Docs", url: "https://example.invalid/docs", method: "GET" }],
  });
  assert.equal(created.status, 201);
  const plg = created.json.plugin;
  assert.match(plg.id, /^plg_[a-f0-9]{24}$/);
  assert.equal(plg.enabled, true);
  assert.equal(plg.available, true);

  // Duplicate name rejected cleanly
  assert.equal((await f.call("/api/custom-plugins", "POST", { name: "CODE-AUDITOR" })).status, 409);

  // Visible immediately in /api/library and capability-catalog without restart
  const lib = await f.call("/api/library");
  assert.equal(lib.status, 200);
  assert.equal(lib.json.customPlugins.items.length, 1);
  assert.equal(lib.json.customPlugins.summary.enabled, 1);

  const cat = await f.relay.prepareCapabilityCatalog({ engine: "codex", project: f.project });
  const tokenName = "mhcap_plg_" + plg.id;
  const catRow = cat.skills.find(s => s.name === tokenName);
  assert.ok(catRow && catRow.available && catRow.source === "mh-plugin");

  // Resolves into runtime skillContext and loadImportedSkill
  const resolved = f.relay.resolveIntegrations({ skillNames: [tokenName] }, { engine: "codex", project: f.project });
  assert.match(resolved.skillContext, /Always inspect input validation/);
  assert.match(resolved.skillContext, /\/audit/);
  const loaded = f.relay.loadImportedSkill("代码审计助手", { engine: "codex", project: f.project });
  assert.equal(loaded.found, true);
  assert.match(loaded.skillContext, /selected_plugin/);

  // Hot unplug (enabled: false) immediately hides from catalog and blocks runtime resolution
  const disabled = await f.call("/api/custom-plugins/" + plg.id, "PATCH", { enabled: false });
  assert.equal(disabled.status, 200);
  assert.equal(disabled.json.plugin.enabled, false);
  const catAfterOff = await f.relay.prepareCapabilityCatalog({ engine: "codex", project: f.project });
  assert.equal(catAfterOff.skills.some(s => s.name === tokenName), false);
  assert.throws(() => f.relay.resolveIntegrations({ skillNames: [tokenName] }, { engine: "codex", project: f.project }), /已停用/);

  // Hot plug back in + persist across restart
  assert.equal((await f.call("/api/custom-plugins/" + plg.id, "PATCH", { enabled: true, description: "更新后的审计插件" })).status, 200);
  await f.restart();
  const afterRestart = await f.call("/api/custom-plugins");
  assert.equal(afterRestart.status, 200);
  assert.equal(afterRestart.json.plugins.length, 1);
  assert.equal(afterRestart.json.plugins[0].description, "更新后的审计插件");

  // Export & import manifest round-trip
  const exported = await f.call("/api/custom-plugins/" + plg.id + "/export");
  assert.equal(exported.status, 200);
  assert.equal(exported.json.format, "huixin-plugin-v1");
  const importedManifest = await f.call("/api/custom-plugins/import", "POST", {
    manifest: JSON.stringify(exported.json),
    name: "code-auditor-copy",
    displayName: "审计副本",
  });
  assert.equal(importedManifest.status, 201);
  assert.equal(importedManifest.json.importedFrom, "manifest");
  assert.equal(importedManifest.json.plugin.name, "code-auditor-copy");

  // Import from local directory with plugin.json and skills/ subfolder
  const localPluginDir = path.join(f.root, "my-local-plugin");
  fs.mkdirSync(path.join(localPluginDir, "skills", "hello-skill"), { recursive: true });
  fs.writeFileSync(path.join(localPluginDir, "plugin.json"), JSON.stringify({
    name: "local-toolkit",
    displayName: "本地工具箱",
    description: "从本地目录导入",
    version: "2.1.0",
    author: "Dev",
    instructions: "Use local toolkit helpers.",
  }));
  fs.writeFileSync(path.join(localPluginDir, "skills", "hello-skill", "SKILL.md"), "---\nname: hello-skill\ndescription: Skill from local plugin\n---\nHello body");

  const importedDir = await f.call("/api/custom-plugins/import", "POST", { dir: localPluginDir });
  assert.equal(importedDir.status, 201);
  assert.equal(importedDir.json.importedFrom, "dir");
  assert.equal(importedDir.json.plugin.localDir, path.resolve(localPluginDir));
  assert.ok(importedDir.json.plugin.skillPaths.some(p => p.endsWith("skills")));

  // Skills inside imported local plugin directory are discovered automatically on sync
  const synced = await f.call("/api/library/sync", "POST", {});
  assert.equal(synced.status, 200);
  assert.ok(synced.json.skills.groups.some(g => g.originalName === "hello-skill" && g.available));

  // Uninstall removes from registry without deleting files on disk
  const delRes = await f.call("/api/custom-plugins/" + importedDir.json.plugin.id, "DELETE");
  assert.equal(delRes.status, 200);
  assert.equal(fs.existsSync(path.join(localPluginDir, "plugin.json")), true);
});

test("custom apps support desktop & web CRUD, launch, detect, export, catalog projection and runtime context", async (t) => {
  const f = await createHttpFixture(t);

  // Create desktop app
  const desktop = await f.call("/api/custom-apps", "POST", {
    name: "Node Runner",
    description: "本地 Node 运行环境",
    category: "dev",
    icon: "🟢",
    appType: "desktop",
    command: process.execPath,
    args: ["--version"],
    aiHint: "需要运行本地脚本测试时可使用此工具",
    capabilities: ["运行脚本", "版本检查"],
  });
  assert.equal(desktop.status, 201);
  const deskApp = desktop.json.app;
  assert.match(deskApp.id, /^app_[a-f0-9]{24}$/);
  assert.equal(deskApp.available, true);

  // Create web app
  const web = await f.call("/api/custom-apps", "POST", {
    name: "内部看板",
    description: "团队实时看板系统",
    category: "office",
    icon: "📊",
    appType: "web",
    url: "https://board.example.invalid/dashboard",
    aiHint: "查看迭代状态时打开看板",
  });
  assert.equal(web.status, 201);
  const webApp = web.json.app;
  assert.equal(webApp.available, true);

  // Reject credentialed URL
  assert.equal((await f.call("/api/custom-apps", "POST", {
    name: "Bad Web", appType: "web", url: "https://user:pass@example.invalid/",
  })).status, 400);

  // Launch desktop & web apps (using injected launcher)
  const launchDesk = await f.call("/api/custom-apps/" + deskApp.id + "/launch", "POST", { args: ["--help"] });
  assert.equal(launchDesk.status, 200);
  assert.equal(launchDesk.json.launched, true);
  assert.equal(f.launches.length, 1);
  assert.deepEqual(f.launches[0].args, ["--version", "--help"]);

  const launchWeb = await f.call("/api/custom-apps/" + webApp.id + "/launch", "POST", {});
  assert.equal(launchWeb.status, 200);
  assert.equal(launchWeb.json.url, "https://board.example.invalid/dashboard");
  assert.equal(f.launches.length, 2);

  // Projected into capability-catalog apps[] and resolvable in resolveIntegrations
  const cat = await f.relay.prepareCapabilityCatalog({ engine: "antigravity", project: f.project });
  assert.equal(cat.apps.length, 2);
  const appTok = "mhcap_app_" + webApp.id;
  const resolved = f.relay.resolveIntegrations({ skillNames: [appTok] }, { engine: "antigravity", project: f.project });
  assert.match(resolved.skillContext, /selected_app/);
  assert.match(resolved.skillContext, /查看迭代状态时打开看板/);

  // Export + persist across restart + toggle + delete
  const exp = await f.call("/api/custom-apps/" + webApp.id + "/export");
  assert.equal(exp.status, 200);
  assert.equal(exp.json.format, "huixin-app-v1");

  assert.equal((await f.call("/api/custom-apps/" + webApp.id, "PATCH", { enabled: false })).status, 200);
  await f.restart();
  const listAfter = await f.call("/api/custom-apps");
  assert.equal(listAfter.json.apps.length, 2);
  assert.equal(listAfter.json.apps.find(a => a.id === webApp.id).enabled, false);

  const detected = await f.call("/api/custom-apps/detect", "POST", {});
  assert.equal(detected.status, 200);
  assert.ok(Array.isArray(detected.json.detected));

  assert.equal((await f.call("/api/custom-apps/" + deskApp.id, "DELETE")).status, 200);
  assert.equal((await f.call("/api/custom-apps")).json.apps.length, 1);
});

test("custom plugins reject linked roots, nested metadata, skill folders and changed runtime files", async (t) => {
  const f = await createHttpFixture(t);
  const outside = path.join(f.root, "outside");
  fs.mkdirSync(outside);
  const manifest = path.join(outside, "plugin.json");
  fs.writeFileSync(manifest, JSON.stringify({ name: "outside-plugin", instructions: "outside-only" }));
  const addDir = dir => f.call("/api/custom-plugins/import", "POST", { dir });
  const link = (dir, name) => fs.symlinkSync(outside, path.join(dir, name), process.platform === "win32" ? "junction" : "dir");
  link(f.root, "linked-plugin");
  assert.equal((await addDir(path.join(f.root, "linked-plugin"))).status, 400);
  for (const name of [".codex-plugin", ".claude-plugin", "skills"]) {
    const dir = fs.mkdtempSync(path.join(f.root, "plugin-"));
    link(dir, name);
    const res = await addDir(dir);
    assert.equal(res.status, 400);
    assert.doesNotMatch(res.text, /outside-only/);
  }
  const linkedManifest = fs.mkdtempSync(path.join(f.root, "plugin-"));
  fs.linkSync(manifest, path.join(linkedManifest, "plugin.json"));
  assert.equal((await addDir(linkedManifest)).status, 400);
  assert.equal(f.relay.listCustomPlugins().summary.total, 0);

  const dir = fs.mkdtempSync(path.join(f.root, "plugin-"));
  const skill = path.join(dir, "SKILL.md");
  fs.writeFileSync(skill, "---\nname: local-demo\n---\nfirst body");
  const created = await addDir(dir);
  assert.equal(created.status, 201);
  const resolve = () => f.relay.resolveIntegrations({ skillNames: ["mhcap_plg_" + created.json.plugin.id] });
  fs.writeFileSync(skill, "second body");
  const context = resolve().skillContext;
  assert.match(context, /second body/);
  assert.doesNotMatch(context, /first body/);
  fs.unlinkSync(skill);
  fs.linkSync(manifest, skill);
  assert.equal(f.relay.listCustomPlugins().plugins[0].available, false);
  assert.throws(resolve, /链接/);
});

test("custom plugins enforce byte limits, validate selected metadata and ignore local bindings in portable manifests", async (t) => {
  const f = await createHttpFixture(t);
  const dir = fs.mkdtempSync(path.join(f.root, "plugin-"));
  const add = body => f.call("/api/custom-plugins/import", "POST", body);
  const manifest = path.join(dir, "plugin.json");
  fs.writeFileSync(manifest, "broken");
  assert.equal((await add({ dir })).status, 400);
  fs.writeFileSync(manifest, "x".repeat(512 * 1024 + 1));
  assert.equal((await add({ dir })).status, 413);
  fs.writeFileSync(manifest, "{}");
  fs.writeFileSync(path.join(dir, "SKILL.md"), "x".repeat(128 * 1024 + 1));
  assert.equal((await add({ dir })).status, 413);
  assert.equal((await add({ manifest: { name: "too-big", instructions: "测".repeat(22000) } })).status, 400);
  assert.equal((await add({ manifest: { name: "bad-endpoint", endpoints: [{ url: "https://example.invalid/%ZZ" }] } })).status, 400);
  const secret = "fixture-value-only";
  const bad = await add({ manifest: { name: "bad", commands: [{ name: "run", prompt: "password=" + secret }] } });
  assert.equal(bad.status, 400);
  assert.ok(!bad.text.includes(secret));
  const result = await add({ manifest: { name: "portable", localDir: dir, enabled: false } });
  assert.equal(result.status, 201);
  assert.equal(result.json.plugin.localDir, "");
  assert.equal(result.json.plugin.enabled, false);
  assert.equal(result.json.plugins.length, 1);
  assert.ok(!fs.readFileSync(path.join(f.dataDir, "custom-plugins.json"), "utf8").includes(secret));
});

test("custom apps validate stored and additional args, cwd, URLs, disabled launches and file picker options", async (t) => {
  const f = await createHttpFixture(t);
  const add = body => f.call("/api/custom-apps", "POST", body);
  const desk = { name: "demo", appType: "desktop", command: process.execPath, args: ["--version"] };
  for (const change of [
    { command: "../tool" }, { command: "node --help" }, { command: "node\n" }, { cwd: "." }, { cwd: process.execPath },
    { args: ["--token", "test-only"] }, { args: ["a".repeat(4097)] }, { args: Array(33).fill("") },
  ]) assert.equal((await add({ ...desk, ...change })).status, 400);
  for (const url of ["file:///invalid", "https:example.invalid", "https://user:password@example.invalid", "https://example.invalid/?%74oken=example",
    "https://example.invalid/#access_token=example", "https://example.invalid/%00", "https://example.invalid/%ff"]) {
    assert.equal((await add({ name: "bad", appType: "web", url })).status, 400);
  }
  for (const body of [{ filters: "constructor" }, { filters: 1 }, { title: ["x"] }, { path: f.root }]) {
    assert.equal((await f.call("/api/system/browse-file", "POST", body)).status, 400);
  }
  const desktop = (await add({ ...desk, cwd: f.project })).json.app;
  const web = (await add({ name: "valid", appType: "web", url: "http://127.0.0.1:8188/?tab=overview" })).json.app;
  const launch = (app, body) => f.call("/api/custom-apps/" + app.id + "/launch", "POST", body);
  for (const body of [{ args: 1 }, { args: [null] }, { args: ["line\nbreak"] }, { args: Array(32).fill("x") },
    { args: ["--api-key", "fixture"] }, { cwd: process.execPath }, { cwd: 10 }, { cwd: "." }, { command: "tool" }]) {
    assert.equal((await launch(desktop, body)).status, 400);
  }
  assert.equal((await launch(web, { args: ["x"] })).status, 400);
  for (const app of [desktop, web]) {
    assert.equal((await f.call("/api/custom-apps/" + app.id, "PATCH", { enabled: false })).status, 200);
    assert.equal((await launch(app, {})).status, 409);
  }
  assert.deepEqual(f.launches, []);
  const { launchEnvironment } = require("../lib/custom-integrations");
  assert.deepEqual(launchEnvironment({ HOME: "test", PATH: "local", SERVICE_TOKEN: "test", NODE_OPTIONS: "test", ELECTRON_RUN_AS_NODE: "1" }),
    { HOME: "test", PATH: "local" });
});

test("custom apps preserve ordinary batch paths with spaces and disallow shell expansion", { skip: process.platform !== "win32" }, async t => {
  const f = await createHttpFixture(t);
  const command = path.join(f.root, "sample tool.cmd");
  fs.writeFileSync(command, "");
  const app = f.relay.createCustomApp({ name: "sample", command, args: ["two words"] }).app;
  for (const value of ["%", "!", '"', "&", "|", "<", ">", "^"]) {
    await assert.rejects(f.relay.launchCustomApp(app.id, { args: [value] }), /批处理/);
  }
  assert.equal(f.launches.length, 0);
  await f.relay.launchCustomApp(app.id, { args: ["--help"] });
  const [plan] = f.launches;
  assert.equal(plan.shell, false);
  assert.equal(plan.windowsVerbatimArguments, true);
  assert.deepEqual(plan.args, ["/d", "/v:off", "/s", "/c", '""' + command + '" "two words" "--help""']);
});

test("custom registries preserve concurrent additions, refuse corrupted data and revalidate before launch", async t => {
  const f = await createHttpFixture(t);
  for (const key of ["apps", "plugins"]) {
    const route = "/api/custom-" + key;
    const add = name => f.call(route, "POST", key === "apps" ? { name, appType: "web", url: "https://example.invalid/" } : { name });
    const responses = await Promise.all(Array.from({ length: 12 }, (_, i) => add("test-" + i)));
    assert.ok(responses.every(res => res.status === 201));
    assert.deepEqual((await Promise.all([add("same"), add("same")])).map(res => res.status).sort(), [201, 409]);
    await f.restart();
    const file = path.join(f.dataDir, "custom-" + key + ".json");
    const record = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.equal(record[key].length, 13);
    assert.equal((await f.call(route)).json[key].length, 13);
    if (key === "apps") record.apps[0].url = "https://demo:fixture-value-only@example.invalid/";
    else record.plugins.push(record.plugins[0]);
    const corrupt = JSON.stringify(record);
    fs.writeFileSync(file, corrupt);
    if (key === "apps") {
      const res = await f.call(route + "/" + record.apps[0].id + "/launch", "POST", {});
      assert.equal(res.status, 409);
      assert.doesNotMatch(res.text, /fixture-value-only/);
      assert.deepEqual(f.launches, []);
    }
    assert.equal((await add("new")).status, 409);
    assert.equal(fs.readFileSync(file, "utf8"), corrupt);
  }
});

test("custom registries survive failed atomic replacement and stop writing after owner loss", async t => {
  const f = await createHttpFixture(t);
  const file = path.join(f.dataDir, "custom-plugins.json");
  const created = f.relay.createCustomPlugin({ name: "stable", description: "a".repeat(499) + " b", icon: "\0" });
  const before = fs.readFileSync(file, "utf8");
  assert.equal(f.relay.listCustomPlugins().plugins[0].id, created.plugin.id);
  const original = fs.renameSync;
  const rename = t.mock.method(fs, "renameSync", (source, dest) => {
    if (dest === file) throw Object.assign(new Error("fixture rename denied"), { code: "EPERM" });
    return original(source, dest);
  });
  try { assert.throws(() => f.relay.updateCustomPlugin(created.plugin.id, { enabled: false }), { code: "EPERM" }); }
  finally { rename.mock.restore(); }
  assert.equal(fs.readFileSync(file, "utf8"), before);
  assert.deepEqual(fs.readdirSync(f.dataDir).filter(item => item.startsWith("custom-plugins.json.tmp-")), []);
  f.relay.assertPersistenceWritable = () => { throw new Error("fixture owner lost"); };
  assert.throws(() => f.relay.deleteCustomPlugin(created.plugin.id), /owner lost/);
  assert.throws(() => f.relay.createCustomApp({ name: "new", command: process.execPath }), /owner lost/);
  assert.equal(fs.readFileSync(file, "utf8"), before);
  assert.equal(fs.existsSync(path.join(f.dataDir, "custom-apps.json")), false);
});

test("Antigravity disabled:false and Codex Windows single-quoted TOML MCP configs parse as ready and deduplicate cleanly", async (t) => {
  const f = await createHttpFixture(t);

  // Antigravity mcp_config.json (exact local format with disabled: false and disabled: true)
  const agyCfg = path.join(f.home, ".gemini", "config", "mcp_config.json");
  fs.mkdirSync(path.dirname(agyCfg), { recursive: true });
  fs.writeFileSync(agyCfg, JSON.stringify({
    mcpServers: {
      "colab-mcp": { command: process.execPath, disabled: false },
      "cua-driver": { command: process.execPath, args: ["mcp", "--socket", "\\\\.\\pipe\\cua-driver"], disabled: false },
      "novel-memory": { command: process.execPath, args: ["index.js"], disabled: false },
      "paused-mcp": { command: process.execPath, args: ["--version"], disabled: true },
    },
  }));

  // Antigravity IDE mcp_config.json with identical novel-memory -> should merge cleanly
  const agyIdeCfg = path.join(f.home, ".gemini", "antigravity", "mcp_config.json");
  fs.mkdirSync(path.dirname(agyIdeCfg), { recursive: true });
  fs.writeFileSync(agyIdeCfg, JSON.stringify({
    mcpServers: {
      "novel-memory": { command: process.execPath, args: ["index.js"], disabled: false },
    },
  }));

  // Codex config.toml with Windows single-quoted paths, timeouts, env_vars, and nested [env]
  const codexToml = path.join(f.home, ".codex", "config.toml");
  fs.mkdirSync(path.dirname(codexToml), { recursive: true });
  const winNode = process.execPath.replace(/'/g, "");
  fs.writeFileSync(codexToml, [
    "[mcp_servers.image-bridge]",
    `command = '${winNode}'`,
    `args = ['D:\\tools\\cli.ts', "mcp"]`,
    "startup_timeout_sec = 60.0",
    "tool_timeout_sec = 1200.0",
    "",
    "[mcp_servers.node_repl]",
    `command = '${winNode}'`,
    "args = []",
    'env_vars = ["CODEX_HOME"]',
    "startup_timeout_sec = 120",
    "",
    "[mcp_servers.node_repl.env]",
    'INTERNAL_FLAG = "1"',
    'SECRET_KEY = "SHOULD_NEVER_LEAK_12345"',
    "",
  ].join("\n"));

  // Claude .claude.json with the exact same image-bridge -> should deduplicate with Codex!
  fs.writeFileSync(path.join(f.home, ".claude.json"), JSON.stringify({
    mcpServers: {
      "image-bridge": { command: winNode, args: ["D:\\tools\\cli.ts", "mcp"] },
    },
  }));

  const synced = await f.call("/api/library/sync", "POST", {});
  assert.equal(synced.status, 200);
  assert.ok(!synced.text.includes("SHOULD_NEVER_LEAK_12345"), "nested TOML env value must never leak");

  const groups = synced.json.mcp.groups;
  const byOrig = name => groups.find(g => g.originalName === name);

  assert.equal(byOrig("colab-mcp").runtimeBlocked, false);
  assert.equal(byOrig("colab-mcp").enabled, true);
  assert.equal(byOrig("cua-driver").runtimeBlocked, false);
  assert.equal(byOrig("cua-driver").enabled, true);

  // novel-memory merged from antigravity + antigravity-ide
  const novel = byOrig("novel-memory");
  assert.equal(novel.runtimeBlocked, false);
  assert.equal(novel.sources.length, 2);

  // paused-mcp has disabled: true -> valid & toggleable, starts disabled
  const paused = byOrig("paused-mcp");
  assert.equal(paused.runtimeBlocked, false);
  assert.equal(paused.enabled, false);
  const toggled = await f.call("/api/library/mcp/" + paused.id, "PATCH", { enabled: true });
  assert.equal(toggled.status, 200);
  assert.equal(toggled.json.mcp.groups.find(g => g.id === paused.id).enabled, true);

  // image-bridge deduplicated across Codex + Claude!
  const imgBridge = groups.filter(g => g.originalName === "image-bridge");
  assert.equal(imgBridge.length, 1);
  assert.equal(imgBridge[0].runtimeBlocked, false);
  assert.equal(imgBridge[0].sources.length, 2);

  // node_repl stays safely blocked with detectedEnvKeys & command intact, and supports one-click configure!
  const nodeRepl = byOrig("node_repl");
  assert.equal(nodeRepl.runtimeBlocked, true);
  assert.equal(nodeRepl.nativeManaged, true);
  assert.equal(nodeRepl.command, winNode);
  assert.ok(nodeRepl.detectedEnvKeys.includes("INTERNAL_FLAG"));
  assert.ok(nodeRepl.detectedEnvKeys.includes("CODEX_HOME"));

  const configured = await f.call("/api/library/mcp/" + nodeRepl.id + "/configure", "POST", {
    transport: "stdio",
    command: process.execPath,
    args: ["--version"],
    envRefs: { MY_TOKEN: "TEST_TOKEN" },
  });
  assert.equal(configured.status, 200);
  assert.equal(configured.json.server.runtimeBlocked, false);
  assert.equal(configured.json.server.enabled, true);
  assert.equal(configured.json.server.manual, true);
});

test("plugin cache discovery skips node_modules/backups cleanly, missing entries don't inflate conflicts, and prune/resolve APIs work", async (t) => {
  const f = await createHttpFixture(t);

  // Build deep Codex plugin cache with node_modules + plugin-backup + real skill
  const pkgRoot = path.join(f.home, ".codex", "plugins", "cache", "openai-bundled", "demo", "1.0.0");
  fs.mkdirSync(path.join(pkgRoot, "skills", "demo-skill"), { recursive: true });
  fs.writeFileSync(path.join(pkgRoot, "skills", "demo-skill", "SKILL.md"), "---\nname: demo-skill\ndescription: Real demo skill\n---\nDemo body");
  fs.mkdirSync(path.join(pkgRoot, "node_modules", "a", "b", "c", "d", "e"), { recursive: true });
  const backupRoot = path.join(f.home, ".codex", "plugins", "cache", "openai-curated", "plugin-backup-XYZ", "demo", "0.9.0", "skills", "demo-skill");
  fs.mkdirSync(backupRoot, { recursive: true });
  fs.writeFileSync(path.join(backupRoot, "SKILL.md"), "---\nname: demo-skill\ndescription: Old backup\n---\nOld body");

  // Also create a real content conflict across .codex/skills and .grok/skills
  const codexSkill = path.join(f.home, ".codex", "skills", "shared-tool");
  const grokSkill = path.join(f.home, ".grok", "skills", "shared-tool");
  fs.mkdirSync(codexSkill, { recursive: true });
  fs.mkdirSync(grokSkill, { recursive: true });
  fs.writeFileSync(path.join(codexSkill, "SKILL.md"), "---\nname: shared-tool\ndescription: Codex version\n---\nVersion A");
  fs.writeFileSync(path.join(grokSkill, "SKILL.md"), "---\nname: shared-tool\ndescription: Grok version\n---\nVersion B");

  // Discover roots should NOT mark discoveryPartial due to node_modules depth or pick up plugin-backup-*
  const roots = discoverRoots({ libraryHome: f.home }, []);
  assert.equal(roots.discoveryPartial, false);
  assert.equal(roots.some(r => r.dir().includes("plugin-backup-")), false);

  const synced = await f.call("/api/library/sync", "POST", {});
  assert.equal(synced.status, 200);
  assert.equal(synced.json.partial, false);
  assert.equal(synced.json.diagnostics.hasErrors, false);

  // demo-skill has NO conflict because backup dir was skipped
  const demoGroups = synced.json.skills.groups.filter(g => g.originalName === "demo-skill");
  assert.equal(demoGroups.length, 1);
  assert.equal(demoGroups[0].conflict, false);

  // shared-tool has a genuine conflict (2 available groups)
  const conflictGroups = synced.json.skills.groups.filter(g => g.originalName === "shared-tool");
  assert.equal(conflictGroups.length, 2);
  assert.ok(conflictGroups.every(g => g.conflict && g.activeConflict));

  // Resolve conflict with disable-others
  const codexGroup = conflictGroups.find(g => g.source === "codex");
  const grokGroup = conflictGroups.find(g => g.source === "grok");
  const resolved = await f.call("/api/library/resolve-conflict", "POST", {
    kind: "skills",
    keepId: codexGroup.id,
    mode: "disable-others",
  });
  assert.equal(resolved.status, 200);
  assert.deepEqual(resolved.json.affectedIds, [grokGroup.id]);
  const updatedCodex = resolved.json.library.skills.groups.find(g => g.id === codexGroup.id);
  const updatedGrok = resolved.json.library.skills.groups.find(g => g.id === grokGroup.id);
  assert.equal(updatedCodex.enabled, true);
  assert.equal(updatedGrok.enabled, false);
  assert.equal(updatedCodex.activeConflict, false);
  assert.equal(resolved.json.library.skills.summary.activeConflicts, 0);

  // Delete grokSkill on disk and resync -> grok becomes missing, and codex MUST NOT be flagged conflict anymore!
  fs.rmSync(grokSkill, { recursive: true, force: true });
  const afterDelete = await f.call("/api/library/sync", "POST", {});
  assert.equal(afterDelete.status, 200);
  const liveCodex = afterDelete.json.skills.groups.find(g => g.id === codexGroup.id);
  const missingGrok = afterDelete.json.skills.groups.find(g => g.id === grokGroup.id);
  assert.equal(missingGrok.available, false);
  assert.equal(liveCodex.conflict, false, "a dead missing entry must not mark a live healthy skill as conflicted");
  assert.equal(afterDelete.json.skills.summary.missing, 1);

  // Prune missing removes stale entry cleanly
  const pruned = await f.call("/api/library/prune-missing", "POST", { kind: "skills" });
  assert.equal(pruned.status, 200);
  assert.equal(pruned.json.removedCount, 1);
  assert.deepEqual(pruned.json.removedIds.skills, [grokGroup.id]);
  assert.equal(pruned.json.library.skills.summary.missing, 0);
  assert.equal(fs.existsSync(path.join(codexSkill, "SKILL.md")), true);
});
