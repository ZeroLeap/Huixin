"use strict";
// Real synthetic disk and HTTP; no engines, credential files or external requests.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path"), http = require("node:http"), crypto = require("node:crypto");
const { listProjectTree, readProjectFile, TREE_LIMITS } = require("../lib/workspace-files");
const { createRelay } = require("../lib/relay");
const { createAppServer } = require("../lib/http");
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=", "base64");
function fixture(t, deferCleanup = false) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "mh-tree-backend-")), project = path.join(base, "project");
  fs.mkdirSync(project);
  const cleanup = () => { const target = fs.realpathSync(base), temporary = fs.realpathSync(os.tmpdir()); assert.equal(path.dirname(target).toLowerCase(), temporary.toLowerCase()); assert.match(path.basename(target), /^mh-tree-backend-/); fs.rmSync(target, { recursive: true, force: true }); };
  if (!deferCleanup) t.after(cleanup);
  return { base, project, cleanup, write: (name, value = "synthetic text") => { const file = path.join(project, name); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, value); return file; } };
}
const status = (code) => (error) => error.statusCode === code;
test("real one-level project tree paginates directories first and keeps empty folders", (t) => {
  const f = fixture(t);
  for (const dir of ["empty", "dist", "build", "runtime", ".vscode"]) fs.mkdirSync(path.join(f.project, dir));
  f.write("a.txt"); f.write(".gitignore", "dist/"); f.write("runtime/deep.txt");
  const first = listProjectTree(f.project, { limit: 2 });
  assert.equal(first.path, ""); assert.equal(first.entries.length, 2); assert.equal(first.entries[0].kind, "directory"); assert.equal(first.hasMore, true); assert.match(first.revision, /^[a-f0-9]{64}$/);
  const all = [...first.entries]; let current = first;
  while (current.hasMore) { current = listProjectTree(f.project, { limit: 2, offset: current.nextOffset, revision: current.revision }); all.push(...current.entries); }
  assert.equal(all.length, 7); assert.equal(new Set(all.map(e => e.path)).size, all.length); assert.ok(all.some(e => e.path === "empty")); assert.ok(all.some(e => e.path === "dist")); assert.ok(all.some(e => e.path === ".gitignore")); assert.ok(!all.some(e => e.path.includes("deep.txt")));
  assert.equal(listProjectTree(f.project, { path: "runtime" }).entries[0].path, "runtime/deep.txt");
  assert.equal(listProjectTree(f.project, { path: "empty" }).entries.length, 0);
});
test("directory changes invalidate pagination instead of combining stale pages", (t) => {
  const f = fixture(t); f.write("a"); f.write("b"); const page = listProjectTree(f.project, { limit: 1 });
  f.write("c"); assert.throws(() => listProjectTree(f.project, { offset: 1, limit: 1, revision: page.revision }), status(409));
  assert.throws(() => listProjectTree(f.project, { offset: 1 }), status(400));
  for (const options of [{ limit: 501 }, { limit: 0 }, { offset: -1 }, { offset: "1.2" }]) assert.throws(() => listProjectTree(f.project, options), status(400));
});
test("private names never enter the tree and direct secret reads are rejected", (t) => {
  const f = fixture(t); f.write("ok.txt");
  for (const name of [".env", ".env.example", ".npmrc", "auth.json", "credentials.json", "secrets.toml", "private.key", "id_rsa", ".mh-local-app/data/state.json", ".git/config", ".artifacts/raw", ".codex/auth.json"]) {
    f.write(name, "SYNTHETIC_PRIVATE_NEVER_READ"); assert.throws(() => readProjectFile(f.project, name), status(403));
  }
  assert.deepEqual(listProjectTree(f.project).entries.map(e => e.path), ["ok.txt"]);
  for (const name of [".mh-local-app/data", ".codex/sessions", ".git/objects"]) {
    const privateRoot = path.join(f.base, name); fs.mkdirSync(privateRoot, { recursive: true }); fs.writeFileSync(path.join(privateRoot, "state.json"), "SYNTHETIC_PRIVATE");
    assert.throws(() => listProjectTree(privateRoot), status(403)); assert.throws(() => readProjectFile(privateRoot, "state.json"), status(403));
  }
});
test("absolute paths traversal Windows aliases and links cannot leave the bound project", (t) => {
  const f = fixture(t); f.write("ok.txt");
  for (const name of ["../outside.txt", "/outside.txt", "C:/outside.txt", "C:outside.txt", "dir\\file", "ok.txt:secret", "name.", "name ", "a//b", "./ok.txt"]) assert.throws(() => readProjectFile(f.project, name), status(400));
  const outside = path.join(f.base, "outside"); fs.mkdirSync(outside); fs.writeFileSync(path.join(outside, "outside.txt"), "SYNTHETIC_OUTSIDE");
  const link = path.join(f.project, "linked"); fs.symlinkSync(outside, link, process.platform === "win32" ? "junction" : "dir");
  assert.ok(!listProjectTree(f.project).entries.some(e => e.name === "linked"));
  assert.throws(() => listProjectTree(f.project, { path: "linked" }), status(403)); assert.throws(() => readProjectFile(f.project, "linked/outside.txt"), status(403));
  assert.throws(() => listProjectTree(link), status(403));
  const hard = path.join(f.project, "hard.txt"); fs.linkSync(path.join(outside, "outside.txt"), hard); assert.throws(() => readProjectFile(f.project, "hard.txt"), status(403));
});
test("real text image binary and size-limited previews do not execute HTML or SVG", (t) => {
  const f = fixture(t); f.write("doc.md", "# 中文\nsynthetic"); f.write("page.html", "<script>synthetic()</script>"); f.write("vector.svg", '<svg xmlns="http://www.w3.org/2000/svg"><script>synthetic()</script></svg>'); f.write("image.png", png); f.write("fake.png", "<html>synthetic</html>"); f.write("bin.dat", Buffer.from([0, 1, 2]));
  assert.equal(readProjectFile(f.project, "doc.md").text, "# 中文\nsynthetic");
  assert.equal(readProjectFile(f.project, "page.html").kind, "text"); assert.equal(readProjectFile(f.project, "vector.svg").kind, "text");
  for (const name of ["page.html", "vector.svg", "fake.png"]) assert.throws(() => readProjectFile(f.project, name, { raw: true }), status(415));
  const image = readProjectFile(f.project, "image.png"); assert.equal(image.kind, "image"); assert.equal(image.mime, "image/png"); assert.equal(image.text, undefined); assert.deepEqual(readProjectFile(f.project, "image.png", { raw: true }).body, png);
  assert.equal(readProjectFile(f.project, "bin.dat").kind, "binary");
  f.write("large.txt", Buffer.alloc(TREE_LIMITS.maxTextBytes + 1, 97)); assert.throws(() => readProjectFile(f.project, "large.txt"), status(413));
});
test("changing a file between path validation and open is rejected before reading bytes", (t) => {
  const f = fixture(t); const original = f.write("race.txt", "synthetic original"), other = f.write("other.txt", "synthetic changed");
  const open = fs.openSync, read = fs.readSync; let reads = 0;
  fs.openSync = function (name, flags, ...rest) { if (name === original) { fs.renameSync(original, original + ".old"); fs.renameSync(other, original); } return open.call(this, name, flags, ...rest); };
  fs.readSync = function (...args) { reads++; return read.apply(this, args); };
  try { assert.throws(() => readProjectFile(f.project, "race.txt"), status(409)); assert.equal(reads, 0); }
  finally { fs.openSync = open; fs.readSync = read; }
});
async function service(t) {
  const f = fixture(t, true); f.write("nested/hello.md", "# Synthetic preview"); f.write("image.png", png); f.write(".env", "SYNTHETIC_PRIVATE");
  let engines = 0;
  const relay = createRelay({ dataDir: path.join(f.base, "data"), noModelCalls: true, resolveEngines: () => [], createCodex: () => { engines++; throw Error("Engine forbidden"); } });
  const session = relay.createSession({ project: f.project, engine: "codex" });
  const server = createAppServer({ relay, port: 0, noModelCalls: true }); await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await relay.close(); f.cleanup(); });
  const port = server.address().port, origin = "http://127.0.0.1:" + port, prefix = "/api/sessions/" + session.id;
  const call = (suffix, options = {}) => new Promise((resolve, reject) => {
    const req = http.request({ hostname: "127.0.0.1", port, path: prefix + suffix, method: options.method || "GET", headers: { host: options.host || "127.0.0.1:" + port, ...(options.origin === undefined ? {} : { origin: options.origin }), ...(options.fetchSite ? { "sec-fetch-site": options.fetchSite } : {}) } }, res => { const chunks = []; res.on("data", c => chunks.push(c)); res.on("end", () => { const body = Buffer.concat(chunks); let json; try { json = JSON.parse(body); } catch {} resolve({ status: res.statusCode, body, json, headers: res.headers }); }); }); req.on("error", reject); req.end();
  });
  return { ...f, relay, call, origin, prefix, engines: () => engines };
}
test("real HTTP tree and preview use only the session root and leave state unchanged", async t => {
  const s = await service(t), before = crypto.createHash("sha256").update(fs.readFileSync(path.join(s.base, "data/state.json"))).digest("hex");
  const tree = await s.call("/project-tree?limit=1"); assert.equal(tree.status, 200); assert.equal(tree.json.entries[0].kind, "directory");
  const read = await s.call("/file?path=nested%2Fhello.md"); assert.equal(read.status, 200); assert.equal(read.json.text, "# Synthetic preview");
  const raw = await s.call("/file?path=image.png&raw=1"); assert.equal(raw.status, 200); assert.equal(raw.headers["content-type"], "image/png"); assert.equal(raw.headers["x-content-type-options"], "nosniff"); assert.match(raw.headers["content-security-policy"], /sandbox/); assert.deepEqual(raw.body, png);
  assert.equal((await s.call("/file?path=.env")).status, 403); assert.equal((await s.call("/file?path=..%2Foutside")).status, 400);
  assert.equal((await s.call("/file?path=missing")).status, 404);
  assert.equal(crypto.createHash("sha256").update(fs.readFileSync(path.join(s.base, "data/state.json"))).digest("hex"), before); assert.equal(s.engines(), 0);
});
test("project browse HTTP rejects foreign origins host confusion methods and injected query", async t => {
  const s = await service(t);
  for (const suffix of ["/project-tree", "/file?path=image.png"]) {
    assert.equal((await s.call(suffix, { origin: "http://127.0.0.1:1" })).status, 403);
    assert.equal((await s.call(suffix, { origin: "https://foreign.invalid" })).status, 403);
    assert.equal((await s.call(suffix, { host: "127.0.0.1:1" })).status, 403);
    assert.equal((await s.call(suffix, { fetchSite: "cross-site" })).status, 403);
    assert.equal((await s.call(suffix, { fetchSite: "same-site" })).status, 403);
    assert.equal((await s.call(suffix, { method: "POST", origin: s.origin })).status, 405);
  }
  for (const suffix of ["/project-tree?root=outside", "/project-tree?path=a&path=b", "/project-tree?offset=-1", "/project-tree?limit=99999", "/file?path=image.png&raw=0", "/file?raw=1", "/file?path=a&path=b"]) assert.equal((await s.call(suffix)).status, 400, suffix);
  assert.equal(s.engines(), 0);
  assert.throws(() => s.relay.listSessionProjectTree("__proto__", new URLSearchParams()), status(404));
  assert.throws(() => s.relay.readSessionProjectFile("constructor", new URLSearchParams({ path: "image.png" })), status(404));
  assert.equal(Object.prototype.draftAttachments, undefined);
});
