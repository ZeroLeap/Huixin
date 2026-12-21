"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { createKnowledgeVault } = require("../lib/knowledge-vault");
const { acquireDataOwnership } = require("../lib/store-ownership");

async function fixture(t) {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "mh-vault-test-"));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  const dataDir = path.join(tmp, "data");
  const source = path.join(tmp, "笔记 Vault");
  await fs.mkdir(source);
  const vault = createKnowledgeVault({ dataDir });
  const call = (method, suffix, fields) => vault.dispatch(method, "/api/memory/vaults" + suffix, fields);
  return { tmp, source, dataDir, call };
}
const status = n => e => e.statusCode === n;

test("mount keeps external edits visible; file tree and graph use real paths, aliases, fragments and backlinks", async t => {
  const { source, dataDir, call } = await fixture(t);
  await fs.mkdir(path.join(source, "设计"));
  await fs.mkdir(path.join(source, ".obsidian"));
  await fs.writeFile(path.join(source, ".obsidian", "hidden.md"), "[[不可见]]");
  await fs.writeFile(path.join(source, "设计", "索引.md"), "[[目录#^段|来源]] [[缺页]] [[目录]]\n`[[假链接]]`\n~~~js\n[[代码]]\n~~~\n%% [[注释]] %%\n[网页](https://example.com)\n");
  await fs.writeFile(path.join(source, "目录.md"), "[[设计/索引|入口]]");
  const registered = await call("POST", "", { mode: "mount", path: source });
  const vaultId = registered.vault.id;
  assert.deepEqual(await call("POST", "", { mode: "mount", path: source }), registered);
  const { tree } = await call("GET", "/tree", { vaultId });
  assert.deepEqual(tree.map(e => e.path), ["设计", "目录.md"]);
  assert.equal(tree[0].children[0].path, "设计/索引.md");
  const graph = await call("GET", "/graph", { vaultId });
  assert.equal(graph.nodes.length, 2);
  assert.equal(graph.edges.length, 2);
  assert.deepEqual(graph.unresolved, [{ source: "设计/索引.md", target: "缺页" }]);
  assert.deepEqual(await call("GET", "/backlinks", { vaultId, path: "目录.md" }), { backlinks: ["设计/索引.md"], links: ["设计/索引.md"] });
  await fs.writeFile(path.join(source, "目录.md"), "外部编辑");
  const fresh = createKnowledgeVault({ dataDir });
  const response = await fresh.dispatch("GET", "/api/memory/vaults/note", { vaultId, path: "目录.md" });
  assert.equal(response.note.content, "外部编辑");
});

test("import isolates the Markdown copy, preserves empty folders and refuses to index itself", async t => {
  const { source, tmp, call } = await fixture(t);
  await fs.writeFile(path.join(source, "记录.md"), "初始\r\n");
  await fs.writeFile(path.join(source, "图片.png"), "无关附件");
  await fs.mkdir(path.join(source, "空文件夹"));
  const { vault } = await call("POST", "", { mode: "import", path: source });
  await fs.writeFile(path.join(source, "记录.md"), "外部变更");
  const q = { vaultId: vault.id, path: "记录.md" };
  const { note } = await call("GET", "/note", q);
  assert.equal(note.content, "初始\r\n");
  await call("POST", "/note", { ...q, content: "副本变更", expectedRevision: note.revision });
  assert.equal(await fs.readFile(path.join(source, "记录.md"), "utf8"), "外部变更");
  assert.deepEqual((await call("GET", "/tree", { vaultId: vault.id })).tree.map(e => e.name), ["空文件夹", "记录.md"]);
  await assert.rejects(call("POST", "", { mode: "import", path: tmp }), status(400));
});

test("new notes require a null revision and racing saves keep exactly one version", async t => {
  const { call } = await fixture(t);
  const q = { vaultId: "local", path: "工作/新笔记.md" };
  assert.deepEqual((await call("GET", "", {})).vaults.map(v => v.id), ["local"]);
  await assert.rejects(call("POST", "/note", { ...q, content: "x" }), status(400));
  const { note } = await call("POST", "/note", { ...q, content: "", expectedRevision: null });
  await assert.rejects(call("POST", "/note", { ...q, content: "x", expectedRevision: null }), status(409));
  const result = await Promise.allSettled(["first", "second"].map(content => call("POST", "/note", { ...q, content, expectedRevision: note.revision })));
  assert.equal(result.filter(r => r.status === "fulfilled").length, 1);
  assert.equal(result.find(r => r.status === "rejected").reason.statusCode, 409);
  const after = await call("GET", "/note", q);
  assert.deepEqual(after, result.find(r => r.status === "fulfilled").value);
});

test("rejects traversal, linked files and linked parent directories even on explicit write", async t => {
  const { source, tmp, call } = await fixture(t);
  const { vault } = await call("POST", "", { path: source, mode: "mount" });
  const vaultId = vault.id;
  const outside = path.join(tmp, "outside");
  await fs.mkdir(outside);
  await fs.writeFile(path.join(outside, "hidden.md"), "合成外部文件");
  await fs.link(path.join(outside, "hidden.md"), path.join(source, "hard.md"));
  await fs.symlink(outside, path.join(source, "link"), process.platform === "win32" ? "junction" : "dir");
  for (const name of ["../outside/hidden.md", "C:/hidden.md", "目录\\outside.md", "key:stream.md", ".obsidian/config.md", "nul.md", "/root.md"]) {
    await assert.rejects(call("GET", "/note", { vaultId, path: name }), status(400));
  }
  await assert.rejects(call("GET", "/note", { vaultId, path: "hard.md" }), status(409));
  await assert.rejects(call("POST", "/note", { vaultId, path: "link/write.md", content: "x", expectedRevision: null }), status(409));
  assert.deepEqual(await call("GET", "/tree", { vaultId }), { tree: [] });
  assert.deepEqual(await fs.readdir(outside), ["hidden.md"]);
  await assert.rejects(call("GET", "/note", { vaultId, path: "x.md", root: outside }), status(400));
  await assert.rejects(call("PUT", "/note", {}), status(405));
});

test("ambiguous short names stay unresolved; explicit and relative links resolve across folders", async t => {
  const { call } = await fixture(t);
  const write = (name, content) => call("POST", "/note", { vaultId: "local", path: name, content, expectedRevision: null });
  await write("组甲/计划.md", "");
  await write("组乙/计划.md", "[[计划#本地]]");
  await write("项目/索引.md", "[[计划]] [[组甲/计划#概览|详情]] [乙](../组乙/计划.md) %% 隐藏\n[[注释]] %% ``[[内联]]``\n" + "[".repeat(40000));
  const graph = await call("GET", "/graph", { vaultId: "local" });
  assert.deepEqual(graph.unresolved, [{ source: "项目/索引.md", target: "计划" }]);
  const indexEdges = graph.edges.filter(edge => edge.source === "项目/索引.md");
  assert.deepEqual(indexEdges.map(edge => edge.target).sort(), ["组乙/计划.md", "组甲/计划.md"].sort());
});

test("removal is reversible for mounts and imports, including across process restarts", async t => {
  const { source, dataDir, call } = await fixture(t);
  const original = path.join(source, "笔记.md");
  await fs.writeFile(original, "原始内容");
  for (const mode of ["mount", "import"]) {
    const { vault } = await call("POST", "", { mode, path: source });
    const args = { vaultId: vault.id };
    const query = { ...args, path: "笔记.md" };
    const { note } = await call("GET", "/note", query);
    const removed = await call("POST", "/remove", args);
    assert.deepEqual(removed, { vault, archived: true });
    assert.deepEqual(await call("POST", "/remove", args), removed);
    assert.equal((await call("GET", "", {})).vaults.some(v => v.id === vault.id), false);
    assert.deepEqual((await call("GET", "/archived", {})).vaults, [vault]);
    await assert.rejects(call("GET", "/note", query), status(404));
    await assert.rejects(call("POST", "/note", { ...query, content: "迟到的编辑", expectedRevision: note.revision }), status(404));
    assert.deepEqual(await fs.readdir(source), ["笔记.md"]);
    assert.equal(await fs.readFile(original, "utf8"), "原始内容");
    const fresh = createKnowledgeVault({ dataDir });
    assert.deepEqual(await fresh.dispatch("POST", "/api/memory/vaults/restore", args), { vault, archived: false });
    assert.deepEqual((await call("GET", "/note", query)).note, note);
    assert.deepEqual((await call("GET", "/archived", {})).vaults, []);
  }
  await assert.rejects(call("POST", "/remove", { vaultId: "local" }), status(400));
});

test("busy registrations reject removal, restore and writes; offline mounts can be removed without touching their source", async t => {
  const { source, tmp, dataDir, call } = await fixture(t);
  const { vault } = await call("POST", "", { path: source, mode: "mount" });
  const args = { vaultId: vault.id };
  const owner = acquireDataOwnership(path.join(dataDir, "knowledge-vaults", vault.id));
  try {
    await assert.rejects(call("POST", "/remove", args), status(409));
    await assert.rejects(call("POST", "/restore", args), status(409));
    await assert.rejects(call("POST", "/note", { ...args, path: "忙.md", content: "", expectedRevision: null }), status(409));
  } finally { owner.release(); }
  const moved = path.join(tmp, "离线测试目录");
  await fs.rename(source, moved);
  await call("POST", "/remove", args);
  await assert.rejects(call("POST", "/restore", args), status(404));
  assert.deepEqual((await call("GET", "/archived", {})).vaults, [vault]);
  await fs.rename(moved, source);
  assert.deepEqual(await call("POST", "", { path: source, mode: "mount" }), { vault });
  assert.deepEqual((await call("GET", "/archived", {})).vaults, []);
  assert.deepEqual(await fs.readdir(source), []);
});
