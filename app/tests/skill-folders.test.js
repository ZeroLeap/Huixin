"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { attachSkillFolders } = require("../lib/skill-folders");

function fixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "mh-skill-folders-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const dataDir = path.join(base, "state"), selected = path.join(base, "downloads");
  fs.mkdirSync(selected);
  let invalidations = 0;
  const relay = { browseFolder: async () => ({ path: selected }), invalidateCapabilityCatalog: () => invalidations++ };
  attachSkillFolders(relay, { dataDir });
  return { base, dataDir, selected, relay, revision: () => invalidations };
}

test("native choice persists, repeated choices deduplicate, detaching preserves skills", async t => {
  const f = fixture(t);
  assert.deepEqual(f.relay.listSkillFolders(), { folders: [] });
  assert.equal(fs.existsSync(f.dataDir), false);
  const first = await f.relay.chooseSkillFolder({});
  assert.equal(first.folders[0].path, fs.realpathSync(f.selected));
  assert.equal(f.revision(), 1);
  assert.deepEqual(await f.relay.chooseSkillFolder({}), first);
  assert.equal(f.revision(), 1);
  const restarted = {};
  attachSkillFolders(restarted, { dataDir: f.dataDir });
  assert.deepEqual(restarted.listSkillFolders(), first);
  assert.equal(restarted.customSkillRoots()[0].dir, fs.realpathSync(f.selected));
  const item = path.join(f.selected, "fixture");
  fs.mkdirSync(item);
  fs.writeFileSync(path.join(item, "SKILL.md"), "# fixture");
  const removed = f.relay.removeSkillFolder({ id: first.folders[0].id });
  assert.deepEqual(removed.folders, []);
  assert.deepEqual(restarted.customSkillRoots(), []);
  assert.equal(f.revision(), 2);
  assert.equal(fs.readFileSync(path.join(item, "SKILL.md"), "utf8"), "# fixture");
});

test("reject supplied paths, handle cancellation and keep picker single-flight", async t => {
  const f = fixture(t);
  await assert.rejects(f.relay.chooseSkillFolder({ path: f.selected }), { statusCode: 400 });
  let finish;
  f.relay.browseFolder = () => new Promise(resolve => { finish = resolve; });
  const picked = f.relay.chooseSkillFolder({});
  await assert.rejects(f.relay.chooseSkillFolder({}), { statusCode: 409 });
  finish({ path: null });
  assert.equal((await picked).cancelled, true);
  assert.equal(fs.existsSync(f.dataDir), false);
  f.relay.browseFolder = async () => ({ path: f.base });
  await assert.rejects(f.relay.chooseSkillFolder({}), { statusCode: 400 });
  assert.equal(f.revision(), 0);
});

test("replacing a registered folder with a junction cannot authorize a new tree", async t => {
  const f = fixture(t);
  await f.relay.chooseSkillFolder({});
  fs.renameSync(f.selected, path.join(f.base, "moved"));
  fs.mkdirSync(path.join(f.base, "other"));
  fs.symlinkSync(path.join(f.base, "other"), f.selected, process.platform === "win32" ? "junction" : "dir");
  assert.equal(f.relay.listSkillFolders().folders.length, 1);
  assert.deepEqual(f.relay.customSkillRoots(), []);
});

test("custom folder skills resolve for two agents and a retained menu token expires on removal", async t => {
  const f = fixture(t);
  const project = path.join(f.base, "project");
  fs.mkdirSync(project);
  f.relay.listProjects = () => ({ projects: [{ id: "p", path: project }] });
  require("../lib/skills-mcp").attachSkillsMcp(f.relay, {
    dataDir: f.dataDir, skillRoots: [], mcpSources: [], libraryHome: path.join(f.base, "home"),
  });
  const added = await f.relay.chooseSkillFolder({});
  const bundle = path.join(f.selected, "review");
  fs.mkdirSync(bundle);
  fs.writeFileSync(path.join(bundle, "SKILL.md"), "---\nname: review\ndescription: Fixture review\n---\nRead the fixture.");
  const scope = { project, engine: "antigravity" };
  const from = await f.relay.prepareCapabilityCatalog(scope);
  const row = from.skills.find(skill => skill.displayName === "review");
  assert.ok(row?.available);
  const receiver = { project, engine: "codex" };
  await f.relay.prepareCapabilityCatalog(receiver);
  assert.match(f.relay.resolveIntegrations({ skillNames: [row.name] }, receiver).skillContext, /Read the fixture/);
  // Opening the library may also persist a legacy imported row.
  f.relay.syncLibrary({});
  f.relay.removeSkillFolder({ id: added.folders[0].id });
  const refreshed = await f.relay.prepareCapabilityCatalog(receiver);
  assert.equal(refreshed.skills.some(item => item.displayName === "review" && item.available), false);
  assert.throws(() => f.relay.resolveIntegrations({ skillNames: [row.name] }, receiver));
});
