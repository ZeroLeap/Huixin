"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { createRelay } = require("../lib/relay");
const { createAppServer } = require("../lib/http");
const { createMemoryVault } = require("../lib/model-sources");

async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mh-native-file-"));
  const project = path.join(dir, "project"), nativeRoot = path.join(dir, "native"), source = path.join(nativeRoot, "rollout-fixture.jsonl");
  fs.mkdirSync(project); fs.mkdirSync(nativeRoot);
  fs.writeFileSync(path.join(project, "中文 file.txt"), "SYNTHETIC_CURRENT_FILE");
  fs.writeFileSync(path.join(project, ".env"), "SYNTHETIC_PRIVATE");
  const rows = [{ type: "session_meta", payload: { id: "native-file-id", cwd: project, timestamp: "2026-11-15T00:00:00Z" } },
    { type: "event_msg", payload: { type: "agent_message", message: "See 中文 file.txt" } }];
  const write = () => fs.writeFileSync(source, rows.map(JSON.stringify).join("\n") + "\n"); write();
  let scans = 0, credentialReads = 0, engines = 0;
  const scanner = { peek: () => [], status: () => ({ scanning: false }), subscribe: () => () => {}, close: async () => {}, scan: async () => { scans++; throw Error("NO_DISCOVERY"); } };
  const vault = createMemoryVault(); vault.get = async () => { credentialReads++; throw Error("NO_CREDENTIALS"); };
  const relay = createRelay({ dataDir: path.join(dir, "data"), noModelCalls: true, engineScanner: scanner, harnessScanner: scanner,
    skillRoots: [], mcpSources: [], libraryHome: path.join(dir, "home"), modelSourceVault: vault, integrationEnv: {},
    nativeHistory: { home: path.join(dir, "home"), roots: { codex: [nativeRoot], grok: [], claude: [], kimi: [], kimi2: [], pi: [], dsh: [] }, cacheMs: 0 },
    artifactTimer: false, schedules: { timer: false }, projectMenu: { timer: false },
    createCodex: () => { engines++; throw Error("NO_ENGINE"); } });
  const server = createAppServer({ relay, port: 0 });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await relay.close();
    assert.equal(scans, 0); assert.equal(credentialReads, 0); assert.equal(engines, 0);
    assert.equal(path.dirname(path.resolve(dir)), path.resolve(os.tmpdir())); assert.match(path.basename(dir), /^mh-native-file-/);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  async function request(route, init = {}) {
    const response = await fetch(origin + route, { ...init, headers: { Origin: origin, "Content-Type": "application/json", ...init.headers } });
    const text = await response.text();
    return { status: response.status, body: (response.headers.get("content-type") || "").includes("application/json") ? JSON.parse(text) : { error: text } };
  }
  const listed = await request("/api/native-sessions");
  const id = listed.body.items[0].id;
  const referenced = await request(`/api/native-sessions/${id}/reference`, { method: "POST", body: "{}" });
  const owner = referenced.body.session.id;
  const page = await request(`/api/native-sessions/${id}/messages`);
  const revision = page.body.sourceRevision;
  const fileUrl = (patch = {}) => `/api/native-sessions/${id}/file?` + new URLSearchParams({ path: "中文 file.txt", ownerSessionId: owner, sourceRevision: revision, ...patch });
  return { relay, dir, project, source, rows, write, request, id, owner, revision, fileUrl };
}

test("native file reader binds source identity, owner, cwd and revision and labels current disk separately from history", async t => {
  const f = await fixture(t), before = JSON.stringify(f.relay.store.state);
  const out = await f.request(f.fileUrl());
  assert.equal(out.status, 200); assert.equal(out.body.text, "SYNTHETIC_CURRENT_FILE");
  assert.equal(out.body.source, "native-workspace-current"); assert.equal(out.body.sourceId, f.id);
  assert.equal(out.body.ownerSessionId, f.owner); assert.equal(out.body.nativeId, "native-file-id");
  assert.equal(out.body.sourceRevision, f.revision); assert.equal(out.body.project, f.project);
  assert.match(out.body.revision, /^[a-f0-9]{64}$/);
  assert.equal(JSON.stringify(f.relay.store.state), before);
  fs.writeFileSync(path.join(f.project, "中文 file.txt"), "UPDATED_CURRENT_DISK");
  const updated = await f.request(f.fileUrl()); assert.equal(updated.status, 200); assert.equal(updated.body.text, "UPDATED_CURRENT_DISK");
  assert.notEqual(updated.body.revision, out.body.revision);
});

test("native file reader rejects unbound owners, stale source, private, missing and escaping paths without creating an engine", async t => {
  const f = await fixture(t);
  const other = f.relay.createSession({ project: f.project, engine: "codex" });
  assert.equal((await f.request(f.fileUrl({ ownerSessionId: other.id }))).status, 409);
  assert.equal((await f.request(f.fileUrl({ sourceRevision: "0".repeat(64) }))).status, 409);
  assert.equal((await f.request(f.fileUrl({ sourceRevision: "" }))).status, 400);
  assert.equal((await f.request(f.fileUrl({ path: "../outside.txt" }))).status, 400);
  assert.equal((await f.request(f.fileUrl({ path: ".env" }))).status, 403);
  assert.equal((await f.request(f.fileUrl({ path: "missing.txt" }))).status, 404);
  assert.equal((await f.request(f.fileUrl(), { headers: { Origin: "http://untrusted.invalid" } })).status, 403);
  f.rows.push({ type: "event_msg", payload: { type: "agent_message", message: "source changed" } }); f.write();
  assert.equal((await f.request(f.fileUrl())).status, 409);
});

test("native file reader rechecks mutable owner binding after asynchronous source verification", async t => {
  const f = await fixture(t), describe = f.relay.nativeHistory.describe;
  let reads = 0;
  f.relay.nativeHistory.describe = async id => {
    const source = await describe(id);
    if (++reads === 2) f.relay.store.state.sessions[f.owner].project = path.join(f.dir, "other-project");
    return source;
  };
  const result = await f.request(f.fileUrl());
  assert.equal(result.status, 409);
  assert.equal(JSON.stringify(result.body).includes("SYNTHETIC_CURRENT_FILE"), false);
});
test("session and native HTTP explicitly resolve safe basename links without relaxing owner or query guards", async t => {
  const f = await fixture(t); fs.mkdirSync(path.join(f.project, "src"));
  fs.writeFileSync(path.join(f.project, "src/model.js"), "SYNTHETIC_RESOLVED_MODEL");
  const current = "/api/sessions/" + f.owner + "/file?";
  const before = JSON.stringify(f.relay.store.state);
  for (const url of [current + "path=model.js&resolve=basename", f.fileUrl({ path: "model.js", resolve: "basename" })]) {
    const result = await f.request(url); assert.equal(result.status, 200);
    assert.equal(result.body.path, "src/model.js"); assert.equal(result.body.text, "SYNTHETIC_RESOLVED_MODEL");
    assert.equal(result.body.ownerSessionId, f.owner); assert.equal(result.body.project, f.project);
    assert.equal(result.body.resolution.requestedPath, "model.js");
  }
  assert.equal(JSON.stringify(f.relay.store.state), before);
  for (const url of [current + "path=model.js&resolve=anything", current + "path=model.js&resolve=basename&resolve=basename", f.fileUrl({ path: "model.js", resolve: "anything" }), f.fileUrl({ path: "model.js", resolve: "basename", sourceRevision: "0".repeat(64) })]) {
    assert.ok([400, 409].includes((await f.request(url)).status), url);
  }
  fs.mkdirSync(path.join(f.project, "other")); fs.writeFileSync(path.join(f.project, "other/model.js"), "OTHER");
  const ambiguous = await f.request(f.fileUrl({ path: "model.js", resolve: "basename" }));
  assert.equal(ambiguous.status, 409); assert.equal(ambiguous.body.fileResolution.complete, true);
  assert.deepEqual(ambiguous.body.fileResolution.candidates, ["other/model.js", "src/model.js"]);
  assert.equal((await f.request(f.fileUrl({ path: ".env", resolve: "basename" }))).status, 403);
  assert.equal((await f.request(f.fileUrl({ path: "../model.js", resolve: "basename" }))).status, 400);
  const other = f.relay.createSession({ project: f.project, engine: "codex" });
  assert.equal((await f.request(f.fileUrl({ path: "model.js", resolve: "basename", ownerSessionId: other.id }))).status, 409);
});
