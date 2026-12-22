"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { attachMhResourceFiles } = require("../lib/mh-resource-files");

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "mh-resource-fixture-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const project = path.join(home, "demo");
  fs.mkdirSync(project);
  let changes = 0;
  const relay = { listProjects: () => ({ projects: [{ id: "demo", path: project }] }), invalidateCapabilityCatalog() { changes++; } };
  attachMhResourceFiles(relay, { libraryHome: home });
  return { home, project, relay, changes: () => changes };
}

test("resource copies have independent scopes; compare-and-swap preserves an edited file", t => {
  const { relay, home, changes } = fixture(t);
  assert.deepEqual(relay.listMhResources({}).items, []);
  assert.equal(fs.existsSync(path.join(home, ".huixin")), false);
  assert.equal(fs.existsSync(path.join(home, ".mh")), false);
  const draft = { scope: "user", kind: "prompts", name: "review", content: "# 审查", expectedRevision: null };
  const user = relay.writeMhResource(draft);
  const shared = relay.writeMhResource({ ...draft, scope: "project", projectId: "demo", content: "project" });
  assert.notEqual(user.root, shared.root);
  assert.deepEqual(relay.listMhResources({ kind: "agents" }).items, []);
  assert.deepEqual(relay.listMhResources({ kind: "prompts" }).items.map(i => i.name), ["review"]);
  const changed = relay.writeMhResource({ ...draft, expectedRevision: user.item.revision, content: "updated" });
  assert.throws(() => relay.writeMhResource({ ...draft, expectedRevision: user.item.revision }), { statusCode: 409 });
  assert.throws(() => relay.writeMhResource(draft), { statusCode: 409 });
  assert.equal(relay.readMhResource(draft).item.revision, changed.item.revision);
  assert.equal(relay.readMhResource({ ...draft, scope: "project", projectId: "demo" }).item.content, "project");
  assert.equal(changes(), 3);
  const writer = require("../lib/store-ownership").acquireDataOwnership(user.root);
  try {
    assert.throws(() => relay.writeMhResource({ ...draft, expectedRevision: changed.item.revision }), { statusCode: 409 });
  } finally { writer.release(); }
  assert.equal(relay.readMhResource(draft).item.content, "updated");
});

test("skills keep bundled siblings; MCP aliases admit references only", t => {
  const { relay } = fixture(t);
  const draft = { kind: "skills", name: "audit", content: "---\nname: audit\ndescription: Audit all rows\n---\nCheck.", expectedRevision: null };
  const item = relay.writeMhResource(draft).item;
  assert.equal(path.basename(item.path), "SKILL.md");
  const ref = path.join(path.dirname(item.path), "notes.txt");
  fs.writeFileSync(ref, "reference");
  relay.writeMhResource({ ...draft, content: draft.content + " Again.", expectedRevision: item.revision });
  assert.equal(fs.readFileSync(ref, "utf8"), "reference");
  assert.throws(() => relay.writeMhResource({ ...draft, name: "another" }), { statusCode: 400 });
  const alias = { kind: "mcp", name: "design", expectedRevision: null, content: '{"server":"design-kit"}' };
  assert.equal(relay.writeMhResource(alias).item.content, alias.content);
  assert.throws(() => relay.writeMhResource({ ...alias, content: '{"command":"some-tool"}' }), { statusCode: 400 });
  assert.throws(() => relay.writeMhResource({ ...alias, content: '{"server":"design","env":{}}' }), { statusCode: 400 });
});

test("rejects arbitrary project roots, traversals, device names, and linked files", t => {
  const { relay, home, project } = fixture(t);
  const draft = { kind: "agents", name: "writer", expectedRevision: null, content: "# Writer" };
  for (const query of [{ scope: "project", projectId: project }, { scope: "user", projectId: "demo" }]) {
    assert.throws(() => relay.writeMhResource({ ...draft, ...query }));
  }
  for (const name of ["../../../outside", "foo:bad", "con", "NUL", "a.b"]) {
    assert.throws(() => relay.writeMhResource({ ...draft, name }), { statusCode: 400 });
  }
  const outside = path.join(home, "external");
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, "writer.md"), "private");
  fs.symlinkSync(outside, path.join(project, ".mh"), process.platform === "win32" ? "junction" : "dir");
  assert.throws(() => relay.listMhResources({ scope: "project", projectId: "demo" }), { statusCode: 409 });
  const result = relay.writeMhResource(draft);
  fs.linkSync(path.join(outside, "writer.md"), path.join(path.dirname(result.item.path), "other.md"));
  assert.throws(() => relay.readMhResource({ ...draft, name: "other" }), { statusCode: 409 });
  assert(!relay.listMhResources({}).items.some(entry => entry.name === "other"));
});

test("registered project aliases resolve once; role and prompt filenames can be Chinese", t => {
  const { relay, project, home } = fixture(t);
  const alias = path.join(home, "project-link");
  fs.symlinkSync(project, alias, process.platform === "win32" ? "junction" : "dir");
  relay.listProjects = () => ({ projects: [{ id: "alias", path: alias }] });
  for (const [kind, name] of [["agents", "前端验收员"], ["prompts", "生成测试用例"]]) {
    const value = { scope: "project", projectId: "alias", kind, name, content: "# " + name, expectedRevision: null };
    const added = relay.writeMhResource(value);
    assert.equal(added.item.path, path.join(fs.realpathSync(project), ".huixin", kind, name + ".md"));
    assert.equal(relay.listMhResources({ ...value }).items[0].name, name);
    assert.equal(relay.readMhResource(value).item.content, value.content);
  }
});

test("attachment downloads are limited to visible references owned by the selected session", t => {
  const { relay } = fixture(t);
  const mine = "a_0123456789abcdef", theirs = "a_1123456789abcdef", missing = "a_2123456789abcdef";
  relay.getSession = id => { assert.equal(id, "s1"); return { id }; };
  relay.files = { get: id => ({ sessionId: id === theirs ? "s2" : "s1", id, name: "brief.md", bytes: 12 }) };
  relay.getSessionAttachmentLifecycle = () => [
    { id: mine, fileState: "stored" }, { id: theirs, fileState: "stored" }, { id: missing, fileState: "missing_disk_file" },
    { id: "../unsafe", fileState: "stored" }
  ];
  assert.deepEqual(relay.listSessionResourceAttachments("s1"), {
    sessionId: "s1", items: [{ id: mine, name: "brief.md", bytes: 12, download: "/api/files/" + mine }]
  });
});
