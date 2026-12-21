"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { attachSkillsMcp } = require("../lib/skills-mcp");
const { fingerprintSkill, discoverRoots, discoverMcpSources, scanSkillSources, createBudget, LIMITS } = require("../lib/library-sources");
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mh-library-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, "a"); const other = path.join(dir, "b");
  fs.mkdirSync(root); fs.mkdirSync(other);
  const config = path.join(dir, "mcp.json"); const second = path.join(dir, "second.json");
  fs.writeFileSync(config, '{"mcpServers":{}}'); fs.writeFileSync(second, '{"mcpServers":{}}');
  const roots = [{ source: "a", label: "A", dir: () => root }, { source: "b", label: "B", dir: () => other }];
  const sources = [{ source: "a", label: "A", kind: "json", file: () => config }, { source: "b", label: "B", kind: "json", file: () => second }];
  const relay = {};
  const opts = { dataDir: path.join(dir, "state"), skillRoots: roots, mcpSources: sources, integrationEnv: {} };
  attachSkillsMcp(relay, opts);
  const skill = (base, folder, script = "A", name = "same") => {
    const target = path.join(base, folder); fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, "SKILL.md"), `---\nname: ${name}\ndescription: synthetic only\n---\nFixture`);
    fs.writeFileSync(path.join(target, "script.js"), script); return target;
  };
  return { dir, root, other, config, second, roots, sources, relay, opts, skill };
}

test("GET does not discover or persist; explicit sync groups full bundles and preserves toggles across restart", t => {
  const f = fixture(t); const first = f.skill(f.root, "first"); f.skill(f.other, "copy");
  assert.equal(f.relay.listLibrary().skills.groups.length, 0);
  assert.equal(fs.existsSync(f.opts.dataDir), false);
  const before = fs.readFileSync(path.join(first, "script.js"));
  let view = f.relay.syncLibrary({});
  assert.equal(view.skills.groups.length, 1); assert.equal(view.skills.summary.duplicates, 1);
  let group = view.skills.groups[0]; assert.equal(group.sources.length, 2);
  assert.equal(group.comparison, "bundle-sha256");
  f.relay.patchLibraryEntry("skills", group.id, { enabled: false });
  assert.deepEqual(f.relay.listImportedSkills().skills, []);
  assert.throws(() => f.relay.resolveIntegrations({ skillNames: [group.name] }), /停用/);
  const restarted = {}; attachSkillsMcp(restarted, f.opts);
  view = restarted.syncLibrary({}); assert.equal(view.skills.groups[0].enabled, false);
  assert.deepEqual(fs.readFileSync(path.join(first, "script.js")), before);
  assert.deepEqual(restarted.resolveIntegrations({}).codexInput, []);
});

test("same SKILL.md and different relative resource are separate conflicts; alias uses original name in Codex", t => {
  const f = fixture(t); f.skill(f.root, "one", "A"); f.skill(f.other, "two", "B");
  const groups = f.relay.syncLibrary({}).skills.groups;
  assert.equal(groups.length, 2); assert.ok(groups.every(group => group.conflict));
  assert.notEqual(groups[0].fingerprint, groups[1].fingerprint); assert.notEqual(groups[0].name, groups[1].name);
  assert.equal(groups[1].displayName, "same");
  const selected = f.relay.resolveIntegrations({ skillNames: [groups[1].name] });
  assert.equal(selected.codexInput[0].name, "same"); assert.match(selected.codexInput[0].path, /two/);
});

test("changed bundle never changes an existing route meaning and cannot run stale selection", t => {
  const f = fixture(t); const skill = f.skill(f.root, "one");
  const old = f.relay.syncLibrary({}).skills.groups[0];
  fs.writeFileSync(path.join(skill, "script.js"), "changed");
  assert.throws(() => f.relay.resolveIntegrations({ skillNames: [old.name] }), /内容已变化/);
  const groups = f.relay.syncLibrary({}).skills.groups;
  assert.equal(groups.length, 2); assert.equal(groups.find(g => g.name === old.name).available, false);
  assert.notEqual(groups.find(g => g.available).name, old.name);
  assert.throws(() => f.relay.resolveIntegrations({ skillNames: [old.name] }), /不存在/);
});

test("only exact simple MCP configs deduplicate; synthetic auth accounts remain separate and never persist", t => {
  const f = fixture(t); const simple = { command: process.execPath, args: ["--version"] };
  const secretA = "SYNTHETIC_ACCOUNT_A"; const secretB = "SYNTHETIC_ACCOUNT_B";
  fs.writeFileSync(f.config, JSON.stringify({ mcpServers: { same: simple, private: { ...simple, env: { TOKEN: secretA } } } }));
  fs.writeFileSync(f.second, JSON.stringify({ mcpServers: { same: simple, private: { ...simple, env: { TOKEN: secretB } }, alternate: { ...simple, args: ["--help"] } } }));
  const view = f.relay.syncLibrary({}); const groups = view.mcp.groups.filter(g => !g.builtin);
  assert.equal(groups.length, 4); assert.equal(groups.find(g => g.originalName === "same").sources.length, 2);
  const privateGroups = groups.filter(g => g.originalName === "private");
  assert.equal(privateGroups.length, 2); assert.ok(privateGroups.every(g => g.runtimeBlocked && g.comparison === "unproven"));
  for (const group of privateGroups) assert.throws(() => f.relay.resolveIntegrations({ mcpServerNames: [group.name] }), /未迁移/);
  const output = JSON.stringify(view) + fs.readFileSync(path.join(f.opts.dataDir, "mcp-imported.json"), "utf8");
  assert.ok(!output.includes(secretA)); assert.ok(!output.includes(secretB));
});

test("manual MCP refs and builtin remain editable and retain disabled preference", t => {
  const f = fixture(t);
  f.relay.upsertMcp({ name: "manual", transport: "http", url: "https://fixture.invalid/mcp", headerRefs: { Authorization: "FIXTURE_AUTH" } });
  const view = f.relay.syncLibrary({}); const group = view.mcp.groups.find(g => g.name === "manual");
  assert.equal(group.manual, true); assert.deepEqual(group.headerRefs, { Authorization: "FIXTURE_AUTH" });
  f.relay.patchLibraryEntry("mcp", group.id, { enabled: false });
  const builtin = view.mcp.groups.find(g => g.builtin); assert.ok(builtin);
  f.relay.patchLibraryEntry("mcp", builtin.id, { enabled: false });
  assert.ok(!f.relay.listMcp().servers.some(g => ["manual", "mh_browser"].includes(g.name)));
  const next = f.relay.syncLibrary({}); assert.equal(next.mcp.groups.find(g => g.name === "manual").enabled, false);
  assert.equal(next.mcp.groups.find(g => g.builtin).enabled, false);
});

test("parse failures retain old groups, expose partial and stop missing entries from composer", t => {
  const f = fixture(t); const skill = f.skill(f.root, "one");
  fs.writeFileSync(f.config, JSON.stringify({ mcpServers: { fixture: { command: process.execPath } } }));
  f.relay.syncLibrary({}); fs.writeFileSync(f.config, "{ invalid");
  fs.rmSync(skill, { recursive: true });
  const next = f.relay.syncLibrary({});
  assert.equal(next.partial, true); assert.equal(next.skills.groups.length, 1); assert.equal(next.skills.groups[0].available, false);
  assert.equal(next.mcp.groups.find(g => g.name === "fixture").available, false);
  assert.deepEqual(f.relay.listImportedSkills().skills, []);
  assert.throws(() => f.relay.resolveIntegrations({ mcpNames: ["fixture"] }), /不存在/);
});

test("trusted shared symlinks deduplicate, escapes fail and bundle bounds reject without mutation", t => {
  const f = fixture(t); const first = f.skill(f.root, "one");
  fs.symlinkSync(first, path.join(f.other, "link"), process.platform === "win32" ? "junction" : "dir");
  const outside = path.join(f.dir, "outside"); f.skill(f.dir, "outside");
  fs.symlinkSync(outside, path.join(f.other, "escape"), process.platform === "win32" ? "junction" : "dir");
  const next = f.relay.syncLibrary({}); assert.equal(next.skills.summary.duplicates, 1); assert.equal(next.partial, true);
  assert.equal(next.skills.groups.find(g => g.path.endsWith("escape")).available, false);
  assert.throws(() => fingerprintSkill(first, f.roots, { ...LIMITS, files: 1 }), /上限/);
  assert.throws(() => f.relay.syncLibrary({ skillRoots: [outside] }), /不接受/);
});

test("default discovery covers registered projects, .system and installed plugin roots in synthetic home", t => {
  const f = fixture(t); const home = path.join(f.dir, "home"); const project = path.join(f.dir, "project");
  for (const root of [path.join(home, ".agents", "skills"), path.join(home, ".codex", "skills", ".system"), path.join(home, ".codex", "plugins", "cache", "registry", "plugin", "1", "skills"), path.join(project, ".dsh", "skills")]) f.skill(root, "synthetic");
  const roots = discoverRoots({ libraryHome: home }, [{ path: project }]);
  assert.ok(roots.some(r => r.source === "codex-system")); assert.ok(roots.some(r => r.source === "codex-plugin"));
  const relay = { listProjects: () => ({ projects: [{ path: project }] }) };
  attachSkillsMcp(relay, { dataDir: path.join(f.dir, "default-state"), libraryHome: home });
  const view = relay.syncLibrary({});
  assert.equal(view.skills.groups.length, 1); assert.equal(view.skills.groups[0].sources.length, 4);
  assert.ok(view.skills.groups[0].sources.some(s => /DSH/.test(s.sourceLabel)));
  assert.ok(view.mcp.sources.some(s => s.source === "dsh" && s.unsupported));
});

test("legacy prune preserves same-name different bundle and sync never invokes deletion", t => {
  const f = fixture(t); const first = f.skill(f.root, "one"); const same = f.skill(f.other, "copy"); const distinct = f.skill(f.other, "different", "B");
  f.relay.importSkill({ id: "a:one" });
  const result = f.relay.pruneSkill({ name: "same" }); assert.equal(result.removed.length, 1);
  assert.equal(fs.existsSync(first), true); assert.equal(fs.existsSync(same), false); assert.equal(fs.existsSync(distinct), true);
});

test("three repeated manual imports are idempotent and changed source gets one stable alias", t => {
  const f = fixture(t); fs.writeFileSync(f.config, JSON.stringify({ mcpServers: { same: { command: process.execPath, args: ["--version"] } } }));
  for (let n = 0; n < 3; n++) f.relay.importMcp({ key: "a:same" });
  assert.equal(f.relay.listMcp().servers.filter(server => !server.builtin).length, 1);
  fs.writeFileSync(f.config, JSON.stringify({ mcpServers: { same: { command: process.execPath, args: ["--help"] } } }));
  for (let n = 0; n < 3; n++) f.relay.importMcp({ key: "a:same" });
  const entries = f.relay.listLibrary().mcp.groups.filter(group => !group.builtin);
  assert.equal(entries.length, 2); assert.equal(new Set(entries.map(entry => entry.id)).size, 2);
  assert.equal(new Set(entries.map(entry => entry.name)).size, 2);
  assert.deepEqual(entries.find(entry => entry.name === "same").args, ["--version"]);
});

test("expanded sources use fixed Agent paths and per-schema transport without reading CLI auth", t => {
  const f = fixture(t); const home = path.join(f.dir, "home"); const project = path.join(f.dir, "project");
  const roots = discoverRoots({ libraryHome: home }, [{ cwd: project }]);
  for (const source of ["codex", "claude", "grok", "dsh", "pi", "kimi", "kimi-legacy", "gemini", "qwen", "copilot", "opencode", "agents"]) assert.ok(roots.some(root => root.source === source), source);
  for (const source of ["pi", "kimi", "gemini", "qwen", "copilot", "opencode"]) assert.ok(roots.some(root => root.source === source + "-project"), source);
  const sources = discoverMcpSources({ libraryHome: home }, [{ cwd: project }]);
  for (const source of ["kimi", "kimi-legacy", "gemini", "qwen", "copilot", "opencode"]) assert.ok(sources.some(row => row.source === source), source);
  const config = (source, value) => { const target = sources.find(row => row.source === source).file(); fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, JSON.stringify(value)); };
  config("gemini", { mcpServers: { geminiSse: { url: "https://gemini.invalid/mcp" }, geminiHttp: { httpUrl: "https://gemini.invalid/mcp" } } });
  config("qwen", { mcpServers: { qwenSse: { url: "https://qwen.invalid/mcp" }, qwenHttp: { httpUrl: "https://qwen.invalid/mcp" } } });
  config("kimi", { mcpServers: { kimi: { transport: "stdio", command: process.execPath, args: ["--version"] } } });
  config("copilot", { mcpServers: { copilot: { type: "local", command: process.execPath }, copilotAdvanced: { type: "local", command: process.execPath, tools: ["*"] } } });
  config("opencode", { mcp: { opencode: { type: "local", command: [process.execPath, "--help"] }, opencodePrivate: { type: "remote", url: "https://opencode.invalid/mcp", oauth: true } } });
  const relay = { listProjects: () => ({ projects: [{ cwd: project }] }) };
  attachSkillsMcp(relay, { libraryHome: home, dataDir: path.join(f.dir, "expanded-state") });
  const view = relay.syncLibrary({}); const groups = view.mcp.groups;
  for (const prefix of ["gemini", "qwen"]) { assert.equal(groups.find(group => group.name === prefix + "Sse").transport, "sse"); assert.equal(groups.find(group => group.name === prefix + "Http").transport, "http"); }
  assert.equal(groups.find(group => group.name === "copilotAdvanced").runtimeBlocked, true);
  assert.equal(groups.find(group => group.name === "opencodePrivate").runtimeBlocked, true);
  assert.deepEqual(groups.find(group => group.name === "opencode").args, ["--help"]);
  assert.ok(groups.some(group => group.sources.some(row => row.source === "kimi")));
  const jsonc = sources.find(row => row.source === "opencode-jsonc").file(); fs.writeFileSync(jsonc, "// synthetic JSONC\n{}");
  const partial = relay.syncLibrary({}); assert.equal(partial.partial, true);
  assert.ok(partial.mcp.sources.find(row => row.source === "opencode-jsonc").unsupported);
});

test("registry parse failure aborts sync without overwriting existing bytes; strict TOML never drops unsupported syntax", t => {
  const f = fixture(t); fs.mkdirSync(f.opts.dataDir); const file = path.join(f.opts.dataDir, "skills-imported.json");
  fs.writeFileSync(file, "{invalid registry");
  assert.throws(() => f.relay.syncLibrary({}), /登记文件读取失败/); assert.equal(fs.readFileSync(file, "utf8"), "{invalid registry");
  const { parseTomlMcp } = require("../lib/skills-mcp");
  const result = parseTomlMcp('[mcp_servers.fixture]\ncommand = "node"\nargs = ["escaped\\\"quote"]\n[mcp_servers.literal]\ncommand = \'C:\\Program Files\\nodejs\\node.exe\'\nargs = [\'a\\b\', "c"]\nstartup_timeout_sec = 60.0\n[mcp_servers.multiline]\ncommand = \'\'\'node\'\'\'\n');
  assert.deepEqual(result[0].args, ['escaped"quote']);
  assert.equal(result[1].runtimeBlocked, false);
  assert.equal(result[1].command, "C:\\Program Files\\nodejs\\node.exe");
  assert.deepEqual(result[1].args, ["a\\b", "c"]);
  assert.equal(result[2].runtimeBlocked, true);
});

test("ambiguous generic MCP transports are blocked and never deduplicated as executable configs", t => {
  const f = fixture(t); const entries = { both: { type: "stdio", command: process.execPath, url: "https://fixture.invalid/mcp" }, httpCommand: { type: "http", command: process.execPath } };
  fs.writeFileSync(f.config, JSON.stringify({ mcpServers: entries })); fs.writeFileSync(f.second, JSON.stringify({ mcpServers: entries }));
  const groups = f.relay.syncLibrary({}).mcp.groups.filter(group => !group.builtin);
  assert.equal(groups.length, 4); assert.ok(groups.every(group => group.runtimeBlocked && group.comparison === "unproven"));
  assert.ok(groups.every(group => group.sources.length === 1));
  for (const group of groups) assert.throws(() => f.relay.resolveIntegrations({ mcpServerNames: [group.name] }), /未迁移/);
});

test("attach, registry GET and empty selection never discover default source directories", t => {
  const f = fixture(t); const original = fs.opendirSync; let opens = 0;
  fs.opendirSync = function () { opens++; throw new Error("unexpected source discovery"); };
  try {
    const relay = {}; attachSkillsMcp(relay, { dataDir: path.join(f.dir, "lazy-state") });
    assert.equal(relay.listLibrary().skills.groups.length, 0);
    assert.equal(relay.listImportedSkills().skills.length, 0); assert.ok(relay.listMcp().servers.some(server => server.builtin));
    assert.deepEqual(relay.resolveIntegrations({}).codexInput, []); assert.equal(opens, 0);
    assert.throws(() => relay.resolveIntegrations({ skillNames: ["missing_skill"] }), /未导入/);
    assert.equal(opens, 0);
  } finally { fs.opendirSync = original; }
});

test("bounded batches retain the complete registry until later sources are verified", t => {
  const f = fixture(t); const target = f.skill(f.root, "one");
  fs.writeFileSync(f.config, JSON.stringify({ mcpServers: { existing: { command: process.execPath } } }));
  f.relay.syncLibrary({});
  const limited = {}; attachSkillsMcp(limited, { ...f.opts, libraryLimits: { files: 2 } });
  const previousBytes = fs.readFileSync(path.join(f.opts.dataDir, "skills-imported.json"));
  let view = limited.syncLibrary({});
  assert.equal(view.syncProgress.pending, true); assert.equal(view.skills.groups.find(group => group.name === "same").available, true);
  assert.equal(view.mcp.groups.find(group => group.name === "existing").available, true);
  assert.deepEqual(fs.readFileSync(path.join(f.opts.dataDir, "skills-imported.json")), previousBytes);
  const scanId = view.syncProgress.scanId;
  for (let attempt = 0; view.syncProgress.pending && attempt < 20; attempt++) {
    view = limited.syncLibrary({}); assert.equal(view.syncProgress.scanId, scanId);
    for (const [key, used] of Object.entries(view.syncProgress.budget.used)) assert.ok(used <= view.syncProgress.budget.limits[key]);
  }
  assert.equal(view.syncProgress.pending, false); assert.equal(view.partial, false);
  assert.equal(view.mcp.groups.find(group => group.name === "existing").available, true);
  const byteLimited = {}; const firstBytes = fs.statSync(path.join(target, "SKILL.md")).size;
  attachSkillsMcp(byteLimited, { ...f.opts, libraryLimits: { bytes: firstBytes } });
  view = byteLimited.syncLibrary({});
  for (let attempt = 0; view.syncProgress.pending && attempt < 20; attempt++) view = byteLimited.syncLibrary({});
  assert.equal(view.syncProgress.pending, false); assert.equal(view.partial, true);
  assert.equal(view.skills.groups.find(group => group.name === "same").available, false);
  assert.throws(() => limited.syncLibrary({ libraryLimits: { bytes: 999999 } }), /不接受/);
});

test("same realpath hashes once but duplicate root attempts consume shared node/item/root budgets", t => {
  const f = fixture(t); f.skill(f.root, "one");
  const roots = Array.from({ length: 8 }, (_, index) => ({ source: "duplicate-" + index, label: "copy", dir: () => f.root }));
  let budget = createBudget({ items: 2 }); let scan = scanSkillSources(roots, budget);
  assert.equal(scan.partial, true); assert.equal(scan.items.length, 2); assert.equal(budget.used.files, 2);
  assert.equal(scan.items[0].fingerprint, scan.items[1].fingerprint); assert.equal(budget.exhausted, true);
  budget = createBudget({ roots: 1 }); scan = scanSkillSources(roots, budget);
  assert.equal(scan.partial, true); assert.equal(scan.items.length, 1); assert.equal(budget.used.roots, 1);
  budget = createBudget({ nodes: 2 }); scan = scanSkillSources(roots, budget);
  assert.equal(scan.partial, true); assert.equal(scan.items.length, 0); assert.equal(budget.exhausted, true);
});

test("MCP per-batch item cap is shared across configs and later configs continue next batch", t => {
  const f = fixture(t); const servers = { a: { command: process.execPath }, b: { command: process.execPath, args: ["--help"] } };
  fs.writeFileSync(f.config, JSON.stringify({ mcpServers: servers })); fs.writeFileSync(f.second, JSON.stringify({ mcpServers: { c: { command: process.execPath, args: ["--version"] }, d: { command: process.execPath, args: ["--other"] } } }));
  const relay = {}; attachSkillsMcp(relay, { ...f.opts, skillRoots: [], libraryLimits: { items: 3 } });
  let view = relay.syncLibrary({});
  assert.equal(view.syncProgress.pending, true); assert.equal(view.mcp.groups.filter(group => !group.builtin).length, 0);
  assert.equal(view.syncProgress.budget.used.items, 3); assert.equal(view.syncProgress.budget.exhausted, true);
  for (let attempt = 0; view.syncProgress.pending && attempt < 10; attempt++) view = relay.syncLibrary({});
  assert.equal(view.syncProgress.pending, false); assert.equal(view.partial, false);
  assert.equal(view.mcp.groups.filter(group => !group.builtin).length, 4);
  assert.ok(view.mcp.groups.some(group => group.name === "d"));
  const meta = JSON.parse(fs.readFileSync(path.join(f.opts.dataDir, "mcp-imported.json"), "utf8")).library;
  assert.equal(meta.budget.exhausted, false); assert.equal(meta.budget.used.items, 2);
});

test("three-source groups are byte stable across three syncs and preserve the registered primary path", t => {
  const f = fixture(t); const target = f.skill(f.root, "first"); f.skill(f.other, "copy");
  const third = path.join(f.dir, "third"); f.skill(third, "third-copy");
  const config = path.join(f.dir, "third.json"); const mcp = JSON.stringify({ mcpServers: { common: { command: process.execPath, args: ["--version"] } } });
  for (const file of [f.config, f.second, config]) fs.writeFileSync(file, mcp);
  const relay = {}; attachSkillsMcp(relay, { ...f.opts,
    skillRoots: f.roots.concat({ source: "c", label: "C", dir: () => third }),
    mcpSources: f.sources.concat({ source: "c", label: "C", kind: "json", file: () => config }) });
  const first = relay.syncLibrary({});
  assert.equal(first.skills.groups[0].path, target); assert.equal(first.skills.groups[0].sources.length, 3);
  assert.equal(first.mcp.groups.find(group => group.name === "common").sources.length, 3);
  const expected = JSON.stringify({ skills: first.skills.groups, mcp: first.mcp.groups });
  for (let iteration = 0; iteration < 3; iteration++) {
    const next = relay.syncLibrary({});
    assert.equal(JSON.stringify({ skills: next.skills.groups, mcp: next.mcp.groups }), expected);
    assert.equal(next.skills.groups[0].path, target);
  }
});

test("a deleted primary switches only to a fully verified equal bundle and remains byte stable", t => {
  const f = fixture(t); const first = f.skill(f.root, "first"); const copy = f.skill(f.other, "copy");
  const original = f.relay.syncLibrary({}).skills.groups[0]; fs.rmSync(first, { recursive: true });
  const next = f.relay.syncLibrary({}).skills.groups[0];
  assert.equal(next.name, original.name); assert.equal(next.fingerprint, original.fingerprint); assert.equal(next.available, true);
  assert.equal(next.path, copy); assert.equal(next.realpath, fs.realpathSync(copy));
  assert.equal(f.relay.resolveIntegrations({ skillNames: [next.name] }).codexInput[0].path, path.join(copy, "SKILL.md"));
  assert.equal(JSON.stringify(f.relay.syncLibrary({}).skills.groups), JSON.stringify([next]));
});

test("a modified primary becomes a separate version while the old route uses the verified original copy", t => {
  const f = fixture(t); const first = f.skill(f.root, "first"); const copy = f.skill(f.other, "copy");
  const original = f.relay.syncLibrary({}).skills.groups[0]; fs.writeFileSync(path.join(first, "script.js"), "changed");
  const next = f.relay.syncLibrary({}).skills.groups; const existing = next.find(group => group.name === original.name);
  assert.equal(next.length, 2); assert.equal(existing.fingerprint, original.fingerprint); assert.equal(existing.available, true); assert.equal(existing.path, copy);
  assert.equal(f.relay.resolveIntegrations({ skillNames: [original.name] }).codexInput[0].path, path.join(copy, "SKILL.md"));
  assert.ok(next.find(group => group.name !== original.name).fingerprint !== original.fingerprint);
  for (let iteration = 0; iteration < 3; iteration++) assert.equal(JSON.stringify(f.relay.syncLibrary({}).skills.groups), JSON.stringify(next));
});

test("a bundle that cannot fit a fresh batch is blocked once and later skills still complete", t => {
  const f = fixture(t); const heavy = f.skill(f.root, "a-heavy", "A", "heavy");
  fs.writeFileSync(path.join(heavy, "extra.js"), "third resource");
  f.skill(f.root, "z-later", "B", "later");
  const relay = {}; attachSkillsMcp(relay, { ...f.opts, libraryLimits: { files: 2 } });
  let view = relay.syncLibrary({}); const id = view.syncProgress.scanId;
  for (let attempt = 0; view.syncProgress.pending && attempt < 20; attempt++) {
    view = relay.syncLibrary({}); assert.equal(view.syncProgress.scanId, id);
    assert.ok(view.syncProgress.budget.used.files <= 2);
  }
  assert.equal(view.syncProgress.pending, false); assert.equal(view.partial, true);
  assert.equal(view.skills.groups.find(group => group.path === heavy).available, false);
  assert.equal(view.skills.groups.find(group => group.originalName === "later").available, true);
});

test("pending sweeps preserve toggles and a failed final write can retry without mutating verified rows", t => {
  const f = fixture(t); f.skill(f.root, "one", "A", "one");
  const original = f.relay.syncLibrary({}).skills.groups[0];
  f.skill(f.root, "two", "B", "two");
  const relay = {}; attachSkillsMcp(relay, { ...f.opts, libraryLimits: { files: 2 } });
  let view = relay.syncLibrary({}); assert.equal(view.syncProgress.pending, true);
  relay.patchLibraryEntry("skills", original.id, { enabled: false });
  const originalRename = fs.renameSync; let injected = false;
  const registry = path.join(f.opts.dataDir, "mcp-imported.json"), previous = fs.readFileSync(registry);
  fs.renameSync = function (file, target) {
    if (!injected && path.resolve(target) === registry) { injected = true; throw new Error("synthetic final write failure"); }
    return originalRename.call(this, file, target);
  };
  try {
    assert.throws(() => { for (let attempt = 0; attempt < 20; attempt++) { view = relay.syncLibrary({}); if (!view.syncProgress.pending) break; } }, /synthetic final write failure/);
  } finally { fs.renameSync = originalRename; }
  assert.equal(injected, true);
  assert.deepEqual(fs.readFileSync(registry), previous);
  assert.equal(relay.listLibrary().syncProgress.pending, true);
  view = relay.syncLibrary({}); assert.equal(view.syncProgress.pending, false);
  assert.equal(view.skills.groups.length, 2); assert.ok(view.skills.groups.every(group => group.available));
  assert.equal(view.skills.groups.find(group => group.id === original.id).enabled, false);
  assert.deepEqual(view.skills.groups.map(group => group.originalName).sort(), ["one", "two"]);
});

test("GET and a long batch do not silently expire pending progress; next POST restarts with a new identity", t => {
  const f = fixture(t); f.skill(f.root, "one", "A", "one"); f.skill(f.other, "two", "B", "two");
  const relay = {}; attachSkillsMcp(relay, { ...f.opts, libraryLimits: { files: 2 } });
  const originalNow = Date.now, originalRead = fs.readSync; let clock = originalNow(), advanced = false;
  Date.now = () => clock;
  fs.readSync = function (...args) { if (!advanced) { clock += 6 * 60 * 1000; advanced = true; } return originalRead.apply(this, args); };
  try {
    const first = relay.syncLibrary({}); assert.equal(first.syncProgress.pending, true);
    const readOnly = relay.listLibrary(); assert.equal(readOnly.syncProgress.scanId, first.syncProgress.scanId);
    assert.equal(readOnly.syncProgress.pending, true);
    const restarted = relay.syncLibrary({}); assert.notEqual(restarted.syncProgress.scanId, first.syncProgress.scanId);
    assert.equal(typeof restarted.syncProgress.pending, "boolean");
  } finally { Date.now = originalNow; fs.readSync = originalRead; }
});

test("legacy unreadable source identity and disabled preference survive the resumable scanner", t => {
  const f = fixture(t); const source = f.skill(f.root, "unreadable");
  fs.writeFileSync(path.join(source, "oversized.bin"), Buffer.alloc(LIMITS.fileBytes + 1));
  const library = require("../lib/library-sources");
  const legacy = library.reconcile("skills", [], scanSkillSources(f.roots));
  legacy[0].enabled = false;
  fs.mkdirSync(f.opts.dataDir); fs.writeFileSync(path.join(f.opts.dataDir, "skills-imported.json"), JSON.stringify({ skills: legacy }));
  const next = f.relay.syncLibrary({}).skills.groups;
  assert.equal(next.length, 1); assert.equal(next[0].id, legacy[0].id); assert.equal(next[0].fingerprint, legacy[0].fingerprint);
  assert.equal(next[0].available, false); assert.equal(next[0].enabled, false);
});

test("MCP discovery and import keep distinct names even when the command is identical", t => {
  const f = fixture(t), same = { command: process.execPath, args: ["--version"] };
  fs.writeFileSync(f.config, JSON.stringify({ mcpServers: { first: same, second: same } }));
  f.relay.importMcp({ key: "a:first" });
  assert.equal(f.relay.detectMcp().servers.find(row => row.name === "second").imported, false);
  f.relay.importMcp({ key: "a:second" });
  assert.deepEqual(f.relay.listMcp().servers.filter(row => !row.builtin).map(row => row.name), ["first", "second"]);
  fs.writeFileSync(f.second, JSON.stringify({ mcpServers: { first: same } }));
  const groups = () => f.relay.syncLibrary({}).mcp.groups.filter(row => !row.builtin);
  const synced = groups();
  assert.deepEqual(synced.map(row => row.sources.length), [2, 1]);
  assert.deepEqual(groups(), synced);
  fs.writeFileSync(f.config, JSON.stringify({ mcpServers: { second: same } }));
  fs.writeFileSync(f.second, "{}");
  const next = groups();
  assert.equal(next.find(row => row.name === "first").available, false);
  assert.equal(next.find(row => row.name === "second").available, true);
});

test("MCP detection uses the same bounded files and redaction as sync and catalog snapshots", async t => {
  const f = fixture(t), marker = "synthetic-value-778", outside = path.join(f.dir, "other");
  fs.mkdirSync(outside);
  const linked = path.join(outside,"linked.json");
  fs.writeFileSync(linked,JSON.stringify({ mcpServers: { external: { command: marker } } }));
  const linkedDir = path.join(f.dir,"redirect");
  fs.symlinkSync(outside,linkedDir,process.platform === "win32" ? "junction" : "dir");
  const relay = {};
  attachSkillsMcp(relay,{ ...f.opts, mcpSources: [
    ...f.sources, { source:"redirect",label:"Link",kind:"json",file:() => path.join(linkedDir,"linked.json") },
  ] });
  fs.writeFileSync(f.second,JSON.stringify({ mcpServers: { oversized:{command:marker} }, padding:"x".repeat(LIMITS.configBytes) }));
  fs.writeFileSync(f.config,JSON.stringify({ mcpServers: {
    custom: { command:process.execPath, args:["--header","X-Test: " + marker] },
    key: { command:process.execPath, args:["--auth",marker] },
    mixed: { url:"https://example.invalid",serverUrl:"https://other.invalid" },
    remote: { url:"file:///hidden/" + marker },
    malformed: { serverUrl:{ nested:marker } },
    empty: { command:process.execPath, env:{} },
  } }));
  const detected = relay.detectMcp();
  assert.ok(detected.sources.find(row => row.source === "b").error);
  assert.ok(detected.sources.find(row => row.source === "redirect").error);
  const view = relay.syncLibrary({}), catalog = await relay.prepareCapabilityCatalog({engine:"codex"});
  for (const name of ["custom","key","mixed","remote","malformed"]) {
    assert.equal(view.mcp.groups.find(row => row.originalName === name).runtimeBlocked,true,name);
    assert.equal(catalog.mcp.find(row => row.displayName === name).available,false,name);
  }
  assert.equal(view.mcp.groups.find(row => row.name === "empty").runtimeBlocked,false);
  const serialized = JSON.stringify([detected,view,catalog]) + ["mcp-imported.json","capability-catalog-summaries.json"]
    .map(file => fs.readFileSync(path.join(f.opts.dataDir,file),"utf8")).join("");
  assert.equal(serialized.includes(marker),false);
});

test("TOML sections ignore multiline examples, preserve quoted names and fail closed on unsupported fields", () => {
  const { parseTomlMcp } = require("../lib/skills-mcp");
  const parsed = parseTomlMcp([
    'notes = """', '[mcp_servers.example]', 'command = "not-config"', '"""',
    '[mcp_servers."actual"]', "command = 'C:\\Program Files\\node.exe'",
    "args = [", "  'C:\\fixture#one', # inline", '  "two",', "]", "enabled = true",
    "[mcp_servers.broken]", 'command = "node"', "enabled = true", "enabled = false",
    "[mcp_servers.invalid]", 'command = "node"', 'args = [,"wrong",,]',
    "[mcp_servers.conflict]", 'command = "node"', "disabled = false", "enabled = false",
  ].join("\n"));
  assert.deepEqual(parsed.map(row => row.name),["actual","broken","invalid","conflict"]);
  assert.deepEqual(parsed[0].args,["C:\\fixture#one","two"]);
  assert.equal(parsed[0].runtimeBlocked,false);
  assert.ok(parsed.slice(1).every(row => row.runtimeBlocked));
  const project = parseTomlMcp('[mcp_servers.demo]\ncommand = "node"\nenv_vars = ["PRIVATE_ENV"]',{source:"codex-project"});
  assert.equal(project[0].runtimeBlocked,true);
  assert.equal(project[0].envRefs,undefined);
  assert.deepEqual(project[0].detectedEnvKeys,["PRIVATE_ENV"]);
});

test("disabled native MCP entries cannot run via an unregistered catalog token or a stale turn", async t => {
  const f = fixture(t), scope = {engine:"codex"};
  const write = disabled => fs.writeFileSync(f.config,JSON.stringify({ mcpServers: { off:{ command:process.execPath, disabled } } }));
  write(true);
  const off = (await f.relay.prepareCapabilityCatalog(scope)).mcp.find(row => row.displayName === "off");
  assert.equal(off.available,false);
  const input = { mcpServerNames:[off.name] };
  assert.throws(() => f.relay.resolveIntegrations(input,scope),/停用/);
  write(false);
  f.relay.invalidateCapabilityCatalog();
  const on = (await f.relay.prepareCapabilityCatalog(scope)).mcp.find(row => row.displayName === "off");
  assert.equal(on.available,true);
  write(true);
  assert.throws(() => f.relay.resolveIntegrations({mcpServerNames:[on.name]},scope),/已改变|停用/);
  const row = f.relay.syncLibrary({}).mcp.groups.find(item => item.name === "off");
  assert.equal(row.enabled,false);
  f.relay.patchLibraryEntry("mcp",row.id,{enabled:true});
  assert.equal(f.relay.syncLibrary({}).mcp.groups.find(item => item.name === "off").enabled,true);
});

test("MCP quick configuration rejects unknown secrets and never overwrites another registration", t => {
  const f = fixture(t), config = { transport:"stdio", command:process.execPath };
  f.relay.upsertMcp({ name:"existing",...config });
  fs.writeFileSync(f.config,JSON.stringify({mcpServers:{ pending:{ command:process.execPath,env:{ FLAG:"synthetic" } } }}));
  const groups = f.relay.syncLibrary({}).mcp.groups;
  const pending = groups.find(row => row.name === "pending"), existing = groups.find(row => row.name === "existing");
  const registry = path.join(f.opts.dataDir,"mcp-imported.json"), before = fs.readFileSync(registry);
  assert.throws(() => f.relay.configureMcpEntry(pending.id,{...config,env:{FLAG:"synthetic"}}), e => e.statusCode === 400);
  assert.throws(() => f.relay.configureMcpEntry(pending.id,{...config,name:"existing"}), e => e.statusCode === 409);
  assert.throws(() => f.relay.configureMcpEntry(existing.id,{...config}), e => e.statusCode === 409);
  assert.deepEqual(fs.readFileSync(registry),before);
  assert.equal(f.relay.configureMcpEntry(pending.id,{...config,envRefs:{FLAG:"EXPLICIT_ENV"}}).server.manual,true);
});

test("read-only installed plugin origins remain distinct, and a disabled custom root leaves the catalog after refresh", async t => {
  const f = fixture(t), home = path.join(f.dir,"home"), cache = path.join(home,".codex","plugins","cache","registry");
  for (const name of ["one","two"]) f.skill(path.join(cache,name,"1.0","skills"),"fixture",name);
  const builtins = discoverRoots({libraryHome:home}).filter(row => row.source === "codex-plugin");
  const scan = scanSkillSources(builtins);
  assert.equal(new Set(scan.items.map(row => row.sources[0].id)).size,2);
  assert.ok(builtins.every(row => row.readOnly));
  f.skill(f.other,"custom","body","custom");
  const relay = {};
  attachSkillsMcp(relay,{ ...f.opts, skillRoots:[] });
  let enabled = true;
  relay.customPluginSkillRoots = () => enabled ? [{ source:"mh-plugin",label:"plugin",dir:f.other,idPrefix:"mh-plugin:test" }] : [];
  relay.syncLibrary({});
  const scope = {engine:"codex"};
  const visible = async () => (await relay.prepareCapabilityCatalog(scope)).skills.some(row => row.displayName === "custom");
  assert.equal(await visible(),true);
  enabled = false;
  relay.invalidateCapabilityCatalog();
  assert.equal(await visible(),false);
});

test("a recovered mirror cannot manufacture a conflict with the same verified bundle", t => {
  const f = fixture(t);
  f.skill(f.root,"one");
  const mirror = f.skill(f.other,"mirror");
  const extra = path.join(mirror,"incomplete.bin");
  fs.writeFileSync(extra,Buffer.alloc(LIMITS.fileBytes + 1));
  const before = f.relay.syncLibrary({}).skills.groups;
  const unreadable = before.find(row => !row.available);
  f.relay.patchLibraryEntry("skills",unreadable.id,{enabled:false});
  fs.unlinkSync(extra);
  const view = f.relay.syncLibrary({}).skills;
  assert.equal(view.summary.conflicts,0);
  assert.equal(view.summary.missing,0);
  assert.ok(view.groups.every(row => row.comparison === "bundle-sha256" && !row.reason));
  assert.equal(view.groups.find(row => row.id === unreadable.id).enabled,false);
  assert.deepEqual(f.relay.syncLibrary({}).skills.groups,view.groups);
});

test("MCP project keys distinguish matching names and continue accepting an unambiguous legacy key", t => {
  const f = fixture(t), relay = {};
  attachSkillsMcp(relay,{ ...f.opts, mcpSources:f.sources.map(source => ({...source,source:"claude-project"})) });
  for (const [file,arg] of [[f.config,"--version"],[f.second,"--help"]]) {
    fs.writeFileSync(file,JSON.stringify({mcpServers:{same:{command:process.execPath,args:[arg]}}}));
  }
  const rows = relay.detectMcp().servers;
  assert.equal(new Set(rows.map(row => row.key)).size,2);
  assert.throws(() => relay.importMcp({key:"claude-project:same"}), e => e.statusCode === 409);
  const selected = rows.find(row => row.args[0] === "--help");
  relay.importMcp({key:selected.key});
  assert.deepEqual(relay.listMcp().servers.find(row => row.name === "same").args,["--help"]);
  fs.writeFileSync(f.second,"{}");
  relay.importMcp({key:"claude-project:same"});
  assert.equal(relay.listMcp().servers.filter(row => !row.builtin).length,2);
});

test("native workspace tool names are reserved across discovery, sync and direct registration", t => {
  const f = fixture(t), reserved = ["mh_web","mh_context_evidence"];
  fs.writeFileSync(f.config, JSON.stringify({ mcpServers:Object.fromEntries(reserved.map(name => [name,{command:process.execPath}])) }));
  const rows = f.relay.syncLibrary({}).mcp.groups;
  for (const name of reserved) {
    const row = rows.find(item => item.originalName === name);
    assert.equal(row.available,false);
    assert.throws(() => f.relay.importMcp({key:"a:" + name}),e => e.statusCode === 400);
    assert.throws(() => f.relay.resolveIntegrations({mcpServerNames:[name]}));
  }
});

test("upgrading a versioned plugin cache prunes the dead old version, rotates route name, and preserves disabled state even when partial", t => {
  const f = fixture(t), home = path.join(f.dir, "home");
  const outside = path.join(f.dir, "outside-root");
  fs.mkdirSync(outside, { recursive: true });
  fs.mkdirSync(path.join(home, ".grok"), { recursive: true });
  fs.symlinkSync(outside, path.join(home, ".grok", "skills"), process.platform === "win32" ? "junction" : "dir");
  const pluginBase = path.join(home, ".codex", "plugins", "cache", "openai-curated-remote", "google-drive");
  const writePluginSkill = (version, body) => {
    const target = path.join(pluginBase, version, "skills", "google-drive");
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, "SKILL.md"), `---\nname: google-drive\ndescription: synthetic plugin ${version}\n---\n${body}`);
    return target;
  };
  writePluginSkill("0.1.28", "version 0.1.28");
  const relay = {};
  attachSkillsMcp(relay, { dataDir: path.join(f.dir, "plugin-upgrade-state"), libraryHome: home, mcpSources: [] });
  let view = relay.syncLibrary({});
  assert.equal(view.partial, true);
  assert.equal(view.skills.groups.length, 1);
  const old = view.skills.groups[0];
  assert.equal(old.name, "google-drive");
  assert.equal(old.available, true);
  relay.patchLibraryEntry("skills", old.id, { enabled: false });

  fs.rmSync(path.join(pluginBase, "0.1.28"), { recursive: true, force: true });
  writePluginSkill("0.1.32", "version 0.1.32 changed");
  view = relay.syncLibrary({});
  assert.equal(view.partial, true);
  assert.equal(view.skills.summary.missing, 0);
  assert.equal(view.skills.summary.conflicts, 0);
  assert.equal(view.skills.groups.length, 1);
  const upgraded = view.skills.groups[0];
  assert.equal(upgraded.available, true);
  assert.match(upgraded.path, /0\.1\.32/);
  assert.notEqual(upgraded.name, old.name);
  assert.equal(upgraded.displayName, "google-drive");
  assert.equal(upgraded.enabled, false);
  assert.throws(() => relay.resolveIntegrations({ skillNames: [old.name] }), /未导入|不存在/);
  assert.throws(() => relay.resolveIntegrations({ skillNames: [upgraded.name] }), /停用/);
  assert.equal(JSON.stringify(relay.syncLibrary({}).skills.groups), JSON.stringify(view.skills.groups));

  relay.patchLibraryEntry("skills", upgraded.id, { enabled: true });
  fs.rmSync(path.join(pluginBase, "0.1.32"), { recursive: true, force: true });
  writePluginSkill("0.1.35", "version 0.1.35 changed again");
  view = relay.syncLibrary({});
  assert.equal(view.skills.summary.missing, 0);
  assert.equal(view.skills.summary.conflicts, 0);
  assert.equal(view.skills.groups.length, 1);
  const third = view.skills.groups[0];
  assert.equal(third.available, true);
  assert.equal(third.enabled, true);
  assert.notEqual(third.name, old.name);
  assert.notEqual(third.name, upgraded.name);
  assert.throws(() => relay.resolveIntegrations({ skillNames: [old.name] }), /未导入|不存在/);
  assert.throws(() => relay.resolveIntegrations({ skillNames: [upgraded.name] }), /未导入|不存在/);
  const resolved = relay.resolveIntegrations({ skillNames: [third.name] });
  assert.equal(resolved.codexInput[0].name, "google-drive");
  assert.match(resolved.codexInput[0].path, /0\.1\.35/);
  assert.equal(JSON.stringify(relay.syncLibrary({}).skills.groups), JSON.stringify(view.skills.groups));
});

test("already-accumulated versioned plugin zombies are cleaned up on next sync without overwriting live preferences", t => {
  const f = fixture(t), home = path.join(f.dir, "home");
  const dataDir = path.join(f.dir, "zombie-cleanup-state");
  const pluginBase = path.join(home, ".codex", "plugins", "cache", "openai-curated-remote", "google-drive");
  const writePluginSkill = (version, body) => {
    const target = path.join(pluginBase, version, "skills", "google-drive");
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, "SKILL.md"), `---\nname: google-drive\ndescription: synthetic ${version}\n---\n${body}`);
  };
  writePluginSkill("0.1.28", "v0.1.28");
  const relay = {};
  attachSkillsMcp(relay, { dataDir, libraryHome: home, mcpSources: [] });
  const dead0128 = { ...relay.syncLibrary({}).skills.groups[0], available: false, enabled: false, reason: "已登记来源未找到；保留启用偏好" };

  fs.rmSync(path.join(pluginBase, "0.1.28"), { recursive: true, force: true });
  writePluginSkill("0.1.32", "v0.1.32");
  const live0132 = relay.syncLibrary({}).skills.groups[0];
  assert.equal(live0132.available, true);

  const storeFile = path.join(dataDir, "skills-imported.json");
  const persisted = JSON.parse(fs.readFileSync(storeFile, "utf8"));
  persisted.skills = [dead0128, { ...live0132, enabled: true }];
  fs.writeFileSync(storeFile, JSON.stringify(persisted, null, 2));

  const cleaned = relay.syncLibrary({}).skills;
  assert.equal(cleaned.summary.missing, 0);
  assert.equal(cleaned.summary.conflicts, 0);
  assert.equal(cleaned.groups.length, 1);
  assert.equal(cleaned.groups[0].id, live0132.id);
  assert.equal(cleaned.groups[0].name, live0132.name);
  assert.equal(cleaned.groups[0].available, true);
  assert.equal(cleaned.groups[0].enabled, true);
  assert.equal(JSON.stringify(relay.syncLibrary({}).skills.groups), JSON.stringify(cleaned.groups));
});

test("in-place updates to codex-system and antigravity-builtin skills replace superseded entries cleanly", t => {
  const f = fixture(t), home = path.join(f.dir, "home");
  const codexDir = path.join(home, ".codex", "skills", ".system", "skill-creator");
  const agyDir = path.join(home, ".gemini", "antigravity-cli", "builtin", "skills", "antigravity-guide");
  const writeBuiltin = (dir, name, body) => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: builtin fixture\n---\n${body}`);
  };
  writeBuiltin(codexDir, "skill-creator", "codex builtin v1");
  writeBuiltin(agyDir, "antigravity-guide", "agy builtin v1");
  const relay = {};
  attachSkillsMcp(relay, { dataDir: path.join(f.dir, "builtin-state"), libraryHome: home, mcpSources: [] });
  let view = relay.syncLibrary({});
  assert.equal(view.skills.groups.length, 2);
  const codexOld = view.skills.groups.find(g => g.source === "codex-system");
  const agyOld = view.skills.groups.find(g => g.source === "antigravity-builtin");
  assert.ok(codexOld && agyOld);
  relay.patchLibraryEntry("skills", agyOld.id, { enabled: false });

  writeBuiltin(codexDir, "skill-creator", "codex builtin v2 updated");
  writeBuiltin(agyDir, "antigravity-guide", "agy builtin v2 updated");
  view = relay.syncLibrary({});
  assert.equal(view.skills.summary.missing, 0);
  assert.equal(view.skills.summary.conflicts, 0);
  assert.equal(view.skills.groups.length, 2);
  const codexNew = view.skills.groups.find(g => g.source === "codex-system");
  const agyNew = view.skills.groups.find(g => g.source === "antigravity-builtin");
  assert.equal(codexNew.available, true);
  assert.equal(codexNew.enabled, true);
  assert.notEqual(codexNew.name, codexOld.name);
  assert.equal(agyNew.available, true);
  assert.equal(agyNew.enabled, false);
  assert.notEqual(agyNew.name, agyOld.name);
  assert.throws(() => relay.resolveIntegrations({ skillNames: [codexOld.name] }), /未导入|不存在/);
  assert.throws(() => relay.resolveIntegrations({ skillNames: [agyOld.name] }), /未导入|不存在/);
  assert.throws(() => relay.resolveIntegrations({ skillNames: [agyNew.name] }), /停用/);
  assert.equal(relay.resolveIntegrations({ skillNames: [codexNew.name] }).codexInput[0].name, "skill-creator");
  assert.equal(JSON.stringify(relay.syncLibrary({}).skills.groups), JSON.stringify(view.skills.groups));

  fs.rmSync(codexDir, { recursive: true, force: true });
  const afterDelete = relay.syncLibrary({}).skills;
  assert.equal(afterDelete.summary.missing, 1);
  assert.equal(afterDelete.groups.find(g => g.name === codexNew.name).available, false);
});

test("deleting a plugin with no replacement, modifying a plugin version in place, or mixed user sources still preserve available: false", t => {
  const f = fixture(t), home = path.join(f.dir, "home");
  const cacheBase = path.join(home, ".codex", "plugins", "cache", "openai-curated-remote");
  const writeSkill = (dir, name, body) => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: fixture\n---\n${body}`);
  };
  const figmaDir = path.join(cacheBase, "figma", "18.0.0", "skills", "figma");
  const visualizeDir = path.join(cacheBase, "visualize", "1.0.55", "skills", "visualize");
  const sharedPluginDir = path.join(cacheBase, "shared-tool", "0.1.0", "skills", "shared-tool");
  const sharedUserDir = path.join(home, ".codex", "skills", "shared-tool");
  writeSkill(figmaDir, "figma", "figma v18");
  writeSkill(visualizeDir, "visualize", "visualize v1");
  writeSkill(sharedPluginDir, "shared-tool", "shared v1");
  writeSkill(sharedUserDir, "shared-tool", "shared v1");

  const relay = {};
  attachSkillsMcp(relay, { dataDir: path.join(f.dir, "plugin-safety-state"), libraryHome: home, mcpSources: [] });
  const before = relay.syncLibrary({}).skills.groups;
  assert.equal(before.length, 3);
  const figmaOld = before.find(g => g.originalName === "figma");
  const visualizeOld = before.find(g => g.originalName === "visualize");
  const sharedOld = before.find(g => g.originalName === "shared-tool");
  assert.equal(sharedOld.sources.length, 2);

  fs.rmSync(path.join(cacheBase, "figma", "18.0.0"), { recursive: true, force: true });
  writeSkill(visualizeDir, "visualize", "visualize v1 tampered in place");
  fs.rmSync(path.join(cacheBase, "shared-tool", "0.1.0"), { recursive: true, force: true });
  writeSkill(path.join(cacheBase, "shared-tool", "0.2.0", "skills", "shared-tool"), "shared-tool", "shared plugin v2");
  writeSkill(sharedUserDir, "shared-tool", "shared user v2");

  const after = relay.syncLibrary({}).skills.groups;
  assert.equal(after.find(g => g.name === figmaOld.name).available, false);
  assert.equal(after.filter(g => g.originalName === "figma").length, 1);
  assert.equal(after.find(g => g.name === visualizeOld.name).available, false);
  assert.equal(after.filter(g => g.originalName === "visualize" && g.available).length, 1);
  assert.equal(after.find(g => g.name === sharedOld.name).available, false);
  assert.equal(after.filter(g => g.originalName === "shared-tool" && g.available).length, 2);
});
