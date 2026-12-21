"use strict";
const { test } = require("node:test"), assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path"), os = require("node:os");
const { createRelay } = require("../lib/relay"), { createAppServer } = require("../lib/http");
const { createMemoryVault } = require("../lib/model-sources");
async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mh-delete-content-")), project = path.join(dir, "project"), root = path.join(dir, "claude", "projects");
  fs.mkdirSync(project, { recursive: true }); fs.mkdirSync(path.join(root, "synthetic-project"), { recursive: true }); fs.writeFileSync(path.join(project, "source.js"), "KEEP_SOURCE");
  let factories = 0, keyReads = 0, instant = "2026-10-26T00:00:00Z";
  const scanner = { peek: () => [], status: () => ({ scanning: false }), subscribe: () => () => {}, close: async () => {}, scan: async () => [] };
  const vault = createMemoryVault(); vault.get = async () => { keyReads++; throw Error("NO_KEYS"); };
  const openRelay = () => createRelay({ dataDir: path.join(dir, "data"), noModelCalls: true, nativeHistory: { home: dir, roots: { claude: [root] }, cacheMs: 0 }, engineScanner: scanner, harnessScanner: scanner,
    modelSourceVault: vault, createCodex: () => { factories++; throw Error("NO_ENGINE"); }, createGrok: () => { factories++; throw Error("NO_ENGINE"); }, skillRoots: [], mcpSources: [], artifactTimer: false,
    schedules: { timer: false }, projectMenu: { timer: false, now: () => instant }, sessionDeletion: { now: () => instant } });
  let relay = openRelay(), server, base;
  async function listen() { server = createAppServer({ relay, publicDir: dir, port: 0 }); await new Promise(r => server.listen(0, "127.0.0.1", r)); base = "http://127.0.0.1:" + server.address().port; }
  async function close() { server.closeAllConnections(); await new Promise(r => server.close(r)); await relay.close(); }
  await listen();
  const request = async (method, route, body, headers = {}) => { const response = await fetch(base + route, { method, headers: Object.fromEntries(Object.entries({ Origin: base, "Content-Type": "application/json", ...headers }).filter(([, value]) => value !== undefined)), ...(body === undefined ? {} : { body: JSON.stringify(body) }) }); return { status: response.status, body: String(response.headers.get("content-type")).includes("application/json") ? await response.json() : { error: await response.text() } }; };
  t.after(async () => { await close(); assert.equal(factories, 0); assert.equal(keyReads, 0); assert.equal(fs.readFileSync(path.join(project, "source.js"), "utf8"), "KEEP_SOURCE"); assert.equal(path.dirname(dir), path.resolve(os.tmpdir())); assert.match(path.basename(dir), /^mh-delete-content-/); fs.rmSync(dir, { recursive: true }); });
  const p = relay.createProject({ path: project, label: "Synthetic" });
  const native = async (withMh = true) => {
    const id = "e58077b6-c090-407d-a80a-e6bf610b1061", file = path.join(root, "synthetic-project", id + ".jsonl");
    fs.writeFileSync(file, JSON.stringify({ type: "user", sessionId: id, cwd: project, uuid: "user-1", parentUuid: null, timestamp: instant, message: { role: "user", content: "NATIVE_SECRET_BODY" } }) + "\n");
    const source = (await relay.nativeCatalogSnapshot({ refresh: true })).items[0]; assert.ok(source);
    let session;
    if (withMh) { session = relay.createSession({ project, engine: "codex" }); session.engine = "claude"; session.nativeIds = { claude: id }; session.nativeId = id; session.nativeHistory = { id: source.id, engine: "claude", nativeId: id, mode: "reference" }; session.messages.push({ id: "m_synthetic", role: "user", text: "MH_SECRET_BODY" }); }
    return { id, file, source, session };
  };
  return { dir, root, project, get relay() { return relay; }, get base() { return base; }, request, p, native, time: value => { instant = value; }, restart: async () => { relay.saveNow(); await close(); relay = openRelay(); await listen(); } };
}
test("project recycle bin moves native bodies, restores bytes, then permanently deletes native and MH media while keeping source", async t => {
  const f = await fixture(t), n = await f.native(), bytes = fs.readFileSync(n.file), session = n.session;
  const attachment = f.relay.files.add({ sessionId: session.id, name: "synthetic.png", mime: "image/png", data: Buffer.from("SYNTHETIC_IMAGE_BODY"), currentIds: [] }); session.draftAttachments = [attachment.id];
  const media = f.relay.files.absPath(attachment.id), url = "/api/projects/" + f.p.id;
  let result = await f.request("POST", url + "/trash", {}); assert.equal(result.status, 200, result.body.error); assert.equal(fs.existsSync(n.file), false); assert.equal((await f.relay.nativeCatalogSnapshot({ refresh: true })).items.length, 0);
  assert.equal((await f.request("PATCH", "/api/sessions/" + session.id, { title: "forbidden" })).status, 409);
  result = await f.request("POST", url + "/restore", {}); assert.equal(result.status, 200, result.body.error); assert.deepEqual(fs.readFileSync(n.file), bytes); assert.equal(session.archived, false);
  assert.equal((await f.request("POST", url + "/trash", {})).status, 200);
  const operation = f.p.trash.operationId, manifestPath = path.join(f.dir, "data", "session-trash", operation + ".json"), manifest = JSON.parse(fs.readFileSync(manifestPath));
  assert.ok(manifest.native[0].manifest.targets.every(target => fs.existsSync(target.quarantined)));
  result = await f.request("POST", url + "/purge", {}); assert.equal(result.status, 200, result.body.error); assert.equal(result.body.scope, "project-session-content"); assert.equal(result.body.deletedMhSessions, 1); assert.equal(result.body.nativeSessionsDeleted, 1); assert.equal(result.body.filesDeleted, 1);
  assert.equal(fs.existsSync(media), false); assert.equal(fs.existsSync(n.file), false); assert.equal(fs.existsSync(manifestPath), false); assert.ok(manifest.native[0].manifest.targets.every(target => !fs.existsSync(target.quarantined)));
  assert.equal(f.relay.store.state.sessions[session.id], undefined); assert.equal(f.relay.files.get(attachment.id), null); assert.equal(f.relay.store.state.projects[f.p.id], undefined);
  const persisted = fs.readFileSync(path.join(f.dir, "data", "state.json"), "utf8"); assert.equal(persisted.includes("MH_SECRET_BODY"), false);
});
test("native-only project has real content cleanup instead of an empty MH-record plan", async t => {
  const f = await fixture(t), n = await f.native(false), url = "/api/projects/" + f.p.id;
  assert.equal((await f.request("POST", url + "/trash", {})).status, 200); assert.equal(fs.existsSync(n.file), false);
  const result = await f.request("POST", url + "/purge", {}); assert.equal(result.status, 200, result.body.error); assert.equal(result.body.deletedMhSessions, 0); assert.equal(result.body.nativeSessionsDeleted, 1);
});
test("permanent session API removes its native body, not just MH metadata", async t => {
  const f = await fixture(t), n = await f.native();
  const result = await f.request("DELETE", "/api/sessions/" + n.session.id); assert.equal(result.status, 200, result.body.error);
  assert.equal(fs.existsSync(n.file), false); assert.equal(f.relay.store.state.sessions[n.session.id], undefined); assert.equal(result.body.nativeSessionsDeleted, 1);
});
test("expiry is disabled by default; enabled expiry deletes the actual captured content", async t => {
  const f = await fixture(t), n = await f.native(); assert.equal((await f.request("POST", "/api/projects/" + f.p.id + "/trash", {})).status, 200);
  f.time("2026-12-01T00:00:00Z"); assert.equal((await f.relay.sweepProjectTrash()).clearedProjects, 0); assert.ok(f.relay.store.state.sessions[n.session.id]);
  f.relay.patchProjectTrashSettings({ enabled: true, retentionDays: 1 }); const result = await f.relay.sweepProjectTrash(); assert.equal(result.clearedProjects, 1); assert.equal(result.nativeSessionsDeleted, 1); assert.equal(f.relay.store.state.sessions[n.session.id], undefined);
});
test("queued child blocks project trash and direct parent deletion before any content moves", async t => {
  const f = await fixture(t), n = await f.native(), bytes = fs.readFileSync(n.file);
  const child = f.relay.createSession({ project: f.project, engine: "codex" }); child.parentSessionId = n.session.id;
  f.relay.store.state.tasks.synthetic_queued = { id: "synthetic_queued", sessionId: child.id, status: "queued" };
  for (const [method, route] of [["POST", "/api/projects/" + f.p.id + "/trash"], ["DELETE", "/api/sessions/" + n.session.id]]) {
    const result = await f.request(method, route, method === "POST" ? {} : undefined); assert.equal(result.status, 409, JSON.stringify(result.body));
    assert.deepEqual(fs.readFileSync(n.file), bytes); assert.ok(f.relay.store.state.sessions[n.session.id]); assert.ok(f.relay.store.state.sessions[child.id]); assert.equal(Boolean(f.p.trashedAt), false);
  }
  const journalRoot = path.join(f.dir, "data", "session-trash"); assert.deepEqual(fs.existsSync(journalRoot) ? fs.readdirSync(journalRoot) : [], []);
  delete f.relay.store.state.tasks.synthetic_queued;
  const result = await f.request("DELETE", "/api/sessions/" + n.session.id); assert.equal(result.status, 200, result.body.error);
  assert.deepEqual(new Set(result.body.removedSessionIds), new Set([n.session.id, child.id])); assert.equal(fs.existsSync(n.file), false);
});
test("session purge removes exclusive attachments and retains bytes referenced by a surviving session", async t => {
  const f = await fixture(t), n = await f.native(), survivor = f.relay.createSession({ project: f.project, engine: "codex" });
  const add = name => f.relay.files.add({ sessionId: n.session.id, name, mime: "text/plain", data: Buffer.from(name), currentIds: [] });
  const shared = add("SHARED_SYNTHETIC_BYTES"), exclusive = add("EXCLUSIVE_SYNTHETIC_BYTES"); n.session.draftAttachments = [shared.id, exclusive.id];
  survivor.messages.push({ id: "m_shared", role: "user", text: "reference", attachments: [{ id: shared.id }] });
  const sharedPath = f.relay.files.absPath(shared.id), exclusivePath = f.relay.files.absPath(exclusive.id);
  const result = await f.request("DELETE", "/api/sessions/" + n.session.id); assert.equal(result.status, 200, result.body.error); assert.equal(result.body.filesDeleted, 1); assert.equal(result.body.sharedFilesRetained, 1);
  assert.equal(fs.existsSync(exclusivePath), false); assert.equal(f.relay.files.get(exclusive.id), null); assert.equal(fs.readFileSync(sharedPath, "utf8"), "SHARED_SYNTHETIC_BYTES"); assert.ok(f.relay.files.get(shared.id)); assert.ok(f.relay.store.state.sessions[survivor.id]);
  await f.restart();
  assert.equal(f.relay.store.state.sessions[n.session.id], undefined); assert.ok(f.relay.store.state.sessions[survivor.id]); assert.equal(fs.readFileSync(sharedPath, "utf8"), "SHARED_SYNTHETIC_BYTES"); assert.ok(f.relay.files.get(shared.id)); assert.equal(f.relay.files.get(exclusive.id), null);
});
test("repeated trash keeps one durable operation and repeat restore or purge cannot fake a deletion", async t => {
  const f = await fixture(t), n = await f.native(), bytes = fs.readFileSync(n.file), url = "/api/projects/" + f.p.id;
  assert.equal((await f.request("POST", url + "/trash", {})).status, 200); const operation = f.p.trash.operationId;
  assert.equal((await f.request("POST", url + "/trash", {})).status, 200); assert.equal(f.p.trash.operationId, operation);
  assert.deepEqual(fs.readdirSync(path.join(f.dir, "data", "session-trash")), [operation + ".json"]);
  assert.equal((await f.request("POST", url + "/restore", {})).status, 200); assert.deepEqual(fs.readFileSync(n.file), bytes);
  assert.equal((await f.request("POST", url + "/restore", {})).status, 409); assert.deepEqual(fs.readFileSync(n.file), bytes);
  assert.equal((await f.request("POST", url + "/trash", {})).status, 200); assert.notEqual(f.p.trash.operationId, operation);
  assert.equal((await f.request("POST", url + "/purge", {})).status, 200); assert.equal((await f.request("POST", url + "/purge", {})).status, 404);
  assert.equal(fs.existsSync(n.file), false); assert.equal(f.relay.store.state.sessions[n.session.id], undefined); assert.deepEqual(fs.readdirSync(path.join(f.dir, "data", "session-trash")), []);
});
test("a fresh Relay restores the exact quarantined native body and previous archive flags", async t => {
  const f = await fixture(t), n = await f.native(), bytes = fs.readFileSync(n.file), url = "/api/projects/" + f.p.id;
  n.session.archived = true; n.session.pinned = true; f.p.pinned = true;
  assert.equal((await f.request("POST", url + "/trash", {})).status, 200); const operation = f.p.trash.operationId;
  await f.restart();
  const persistedProject = f.relay.store.state.projects[f.p.id]; assert.equal(persistedProject.trash.operationId, operation); assert.equal(fs.existsSync(n.file), false);
  assert.equal((await f.request("PATCH", "/api/sessions/" + n.session.id, { title: "still forbidden" })).status, 409);
  const result = await f.request("POST", url + "/restore", {}); assert.equal(result.status, 200, result.body.error); assert.deepEqual(fs.readFileSync(n.file), bytes);
  assert.equal(f.relay.store.state.sessions[n.session.id].archived, true); assert.equal(f.relay.store.state.sessions[n.session.id].pinned, true); assert.equal(persistedProject.pinned, true); assert.equal(persistedProject.trashedAt, null);
  assert.equal(fs.existsSync(path.join(f.dir, "data", "session-trash", operation + ".json")), false);
});
test("restore conflict preserves the occupying file and quarantine for retry after restart", async t => {
  const f = await fixture(t), n = await f.native(), bytes = fs.readFileSync(n.file), url = "/api/projects/" + f.p.id;
  assert.equal((await f.request("POST", url + "/trash", {})).status, 200);
  const journalFile = path.join(f.dir, "data", "session-trash", f.p.trash.operationId + ".json"), before = JSON.parse(fs.readFileSync(journalFile)), payload = before.native[0].manifest.targets[0].quarantined;
  fs.writeFileSync(n.file, "SYNTHETIC_NEW_OCCUPANT");
  const failed = await f.request("POST", url + "/restore", {}); assert.equal(failed.status, 409, JSON.stringify(failed.body)); assert.equal(fs.readFileSync(n.file, "utf8"), "SYNTHETIC_NEW_OCCUPANT"); assert.deepEqual(fs.readFileSync(payload), bytes); assert.ok(f.p.trashedAt); assert.ok(fs.existsSync(journalFile));
  await f.restart(); assert.deepEqual(fs.readFileSync(payload), bytes); fs.unlinkSync(n.file);
  const restored = await f.request("POST", url + "/restore", {}); assert.equal(restored.status, 200, restored.body.error); assert.deepEqual(fs.readFileSync(n.file), bytes); assert.equal(fs.existsSync(payload), false); assert.equal(fs.existsSync(journalFile), false);
});
test("attachment unlink failure keeps metadata and retry journal until a fresh Relay completes purge", async t => {
  const f = await fixture(t), n = await f.native(), url = "/api/projects/" + f.p.id;
  const attachment = f.relay.files.add({ sessionId: n.session.id, name: "locked.txt", mime: "text/plain", data: Buffer.from("SYNTHETIC_LOCKED_BYTES"), currentIds: [] }); n.session.draftAttachments = [attachment.id];
  const media = f.relay.files.absPath(attachment.id); assert.equal((await f.request("POST", url + "/trash", {})).status, 200);
  const journalFile = path.join(f.dir, "data", "session-trash", f.p.trash.operationId + ".json"), unlink = fs.unlinkSync;
  fs.unlinkSync = function(file, ...args) { if (path.resolve(file) === media) throw Object.assign(Error("SYNTHETIC_UNLINK_DENIED"), { code: "EPERM" }); return unlink.call(this, file, ...args); };
  let result; try { result = await f.request("POST", url + "/purge", {}); } finally { fs.unlinkSync = unlink; }
  assert.equal(result.status, 409, JSON.stringify(result.body)); assert.ok(f.relay.store.state.sessions[n.session.id]); assert.ok(f.relay.files.get(attachment.id)); assert.equal(fs.readFileSync(media, "utf8"), "SYNTHETIC_LOCKED_BYTES"); assert.ok(f.p.trashedAt); assert.ok(f.p.trash.blockedReason);
  const journal = JSON.parse(fs.readFileSync(journalFile)); assert.equal(journal.status, "purge-failed"); assert.equal(journal.irreversibleStarted, true); assert.equal(journal.native[0].status, "purged"); assert.equal(fs.existsSync(n.file), false);
  assert.equal((await f.request("POST", url + "/restore", {})).status, 409);
  await f.restart(); assert.ok(f.relay.store.state.sessions[n.session.id]); assert.ok(fs.existsSync(journalFile));
  result = await f.request("POST", url + "/purge", {}); assert.equal(result.status, 200, result.body.error); assert.equal(result.body.filesDeleted, 1); assert.equal(result.body.nativeSessionsDeleted, 1); assert.equal(fs.existsSync(media), false); assert.equal(fs.existsSync(journalFile), false); assert.equal(f.relay.store.state.sessions[n.session.id], undefined); assert.equal(f.relay.files.get(attachment.id), null);
  await f.restart(); assert.equal(f.relay.store.state.projects[f.p.id], undefined); assert.equal(f.relay.store.state.sessions[n.session.id], undefined); assert.equal(f.relay.files.get(attachment.id), null);
});
test("permanent session DELETE removes transcript bytes from both main and last-good state", async t => {
  const f = await fixture(t), n = await f.native(), states = ["state.json", "state.json.last-good"].map(name => path.join(f.dir, "data", name));
  f.relay.saveNow(); f.relay.saveNow();
  for (const file of states) assert.equal(fs.readFileSync(file, "utf8").includes("MH_SECRET_BODY"), true, "precondition: both saved states contain synthetic body");
  const result = await f.request("DELETE", "/api/sessions/" + n.session.id); assert.equal(result.status, 200, result.body.error);
  for (const file of states) { const bytes = fs.readFileSync(file, "utf8"); assert.equal(bytes.includes("MH_SECRET_BODY"), false); assert.equal(JSON.parse(bytes).sessions[n.session.id], undefined); }
  assert.equal(fs.existsSync(n.file), false); assert.equal(fs.readFileSync(path.join(f.project, "source.js"), "utf8"), "KEEP_SOURCE");
  await f.restart(); assert.equal(f.relay.store.state.sessions[n.session.id], undefined);
});
test("failed single-session deletion durably blocks mutation and new children while allowing DELETE retry", async t => {
  const f = await fixture(t), n = await f.native(), route = "/api/sessions/" + n.session.id;
  const attachment = f.relay.files.add({ sessionId: n.session.id, name: "retry.txt", mime: "text/plain", data: Buffer.from("SYNTHETIC_RETRY_BYTES"), currentIds: [] }); n.session.draftAttachments = [attachment.id];
  const media = f.relay.files.absPath(attachment.id), unlink = fs.unlinkSync;
  fs.unlinkSync = function(file, ...args) { if (path.resolve(file) === media) throw Object.assign(Error("SYNTHETIC_UNLINK_DENIED"), { code: "EPERM" }); return unlink.call(this, file, ...args); };
  let failed; try { failed = await f.request("DELETE", route); } finally { fs.unlinkSync = unlink; }
  assert.equal(failed.status, 409, JSON.stringify(failed.body));
  const journalFile = path.join(f.dir, "data", "session-trash", "session_" + n.session.id + ".json"); assert.equal(JSON.parse(fs.readFileSync(journalFile)).status, "purge-failed");
  const assertBlocked = async () => {
    const count = Object.keys(f.relay.store.state.sessions).length;
    assert.equal((await f.request("PATCH", route, { title: "must stay locked" })).status, 409);
    assert.equal((await f.request("POST", "/api/sessions", { project: f.project, engine: "codex", parentSessionId: n.session.id })).status, 409);
    assert.equal(Object.keys(f.relay.store.state.sessions).length, count); assert.ok(f.relay.store.state.sessions[n.session.id]); assert.equal(fs.readFileSync(media, "utf8"), "SYNTHETIC_RETRY_BYTES");
  };
  await assertBlocked(); await f.restart(); await assertBlocked();
  const retried = await f.request("DELETE", route); assert.equal(retried.status, 200, retried.body.error); assert.equal(retried.body.filesDeleted, 1); assert.equal(fs.existsSync(media), false); assert.equal(fs.existsSync(journalFile), false); assert.equal(f.relay.store.state.sessions[n.session.id], undefined);
});
test("project trash blocks creation and native reference during stage await and until restoration", async t => {
  const f = await fixture(t), n = await f.native(), bytes = fs.readFileSync(n.file), route = "/api/projects/" + f.p.id;
  let entered, release; const enteredStage = new Promise(resolve => { entered = resolve; }), continueStage = new Promise(resolve => { release = resolve; });
  const forget = f.relay.nativeHistory.forgetSources;
  f.relay.nativeHistory.forgetSources = async function(ids) { entered(); await continueStage; return forget.call(this, ids); };
  const trash = f.request("POST", route + "/trash", {});
  let timeout; try {
    await Promise.race([enteredStage, new Promise((_, reject) => { timeout = setTimeout(() => reject(Error("synthetic stage await was not reached")), 5000); })]); clearTimeout(timeout);
    assert.equal(Boolean(f.p.trashedAt), false); assert.deepEqual(fs.readFileSync(n.file), bytes);
    const count = Object.keys(f.relay.store.state.sessions).length;
    assert.equal((await f.request("POST", "/api/sessions", { project: f.project, engine: "codex" })).status, 409);
    assert.equal((await f.request("POST", "/api/native-sessions/" + n.source.id + "/reference", {})).status, 409);
    assert.equal((await f.request("POST", "/api/native-sessions/" + n.source.id + "/import", {})).status, 409);
    assert.equal(Object.keys(f.relay.store.state.sessions).length, count); assert.deepEqual(fs.readFileSync(n.file), bytes);
  } finally { clearTimeout(timeout); release(); f.relay.nativeHistory.forgetSources = forget; }
  const result = await trash; assert.equal(result.status, 200, result.body.error); assert.equal(fs.existsSync(n.file), false);
  assert.equal((await f.request("POST", "/api/sessions", { project: f.project, engine: "codex" })).status, 409);
  assert.equal((await f.request("POST", route + "/restore", {})).status, 200); assert.deepEqual(fs.readFileSync(n.file), bytes);
  assert.equal((await f.request("POST", "/api/sessions", { project: f.project, engine: "codex" })).status, 201);
});
test("restart recovers the durable planned checkpoint before stage with either restore or purge", async t => {
  for (const operation of ["restore", "purge"]) {
    const f = await fixture(t), n = await f.native(), bytes = fs.readFileSync(n.file), route = "/api/projects/" + f.p.id;
    const forget = f.relay.nativeHistory.forgetSources;
    // This exact stage boundary follows the real initial journal write and
    // precedes the first native filesystem mutation. Throw simulates exit at
    // that boundary without constructing a hand-written trusted manifest.
    f.relay.nativeHistory.forgetSources = async () => { throw Error("SYNTHETIC_INTERRUPT_AFTER_INITIAL_JOURNAL"); };
    let interrupted; try { interrupted = await f.request("POST", route + "/trash", {}); } finally { f.relay.nativeHistory.forgetSources = forget; }
    assert.equal(interrupted.status, 500, JSON.stringify(interrupted.body)); assert.equal(Boolean(f.p.trashedAt), false); assert.deepEqual(fs.readFileSync(n.file), bytes);
    const journals = fs.readdirSync(path.join(f.dir, "data", "session-trash")); assert.equal(journals.length, 1);
    const journalFile = path.join(f.dir, "data", "session-trash", journals[0]), journal = JSON.parse(fs.readFileSync(journalFile));
    assert.equal(journal.status, "planned"); assert.equal(journal.native[0].status, "planned"); assert.equal(journal.native[0].manifest.status, "planned"); assert.ok(journal.native[0].manifest.targets.every(target => target.location === "original" && !fs.existsSync(target.quarantined)));
    await f.restart(); const recoveredProject = f.relay.store.state.projects[f.p.id]; assert.ok(recoveredProject.trashedAt); assert.equal(recoveredProject.trash.operationId, journal.id); assert.ok(recoveredProject.trash.blockedReason);
    assert.equal((await f.request("POST", "/api/sessions", { project: f.project, engine: "codex" })).status, 409);
    const recovered = await f.request("POST", route + "/" + operation, {}); assert.equal(recovered.status, 200, recovered.body.error); assert.equal(fs.existsSync(journalFile), false);
    if (operation === "restore") { assert.deepEqual(fs.readFileSync(n.file), bytes); assert.ok(f.relay.store.state.sessions[n.session.id]); assert.equal(recoveredProject.trashedAt, null); }
    else { assert.equal(recovered.body.scope, "project-session-content"); assert.equal(recovered.body.nativeSessionsDeleted, 1); assert.equal(recovered.body.deletedMhSessions, 1); assert.equal(fs.existsSync(n.file), false); assert.equal(f.relay.store.state.sessions[n.session.id], undefined); assert.equal(f.relay.store.state.projects[f.p.id], undefined); }
    assert.equal(fs.readFileSync(path.join(f.project, "source.js"), "utf8"), "KEEP_SOURCE");
  }
});
test("restart finishes stale completed restore and purge journals and unlocks the project path", async t => {
  for (const operation of ["restore", "purge"]) {
    const f = await fixture(t), n = await f.native(), bytes = fs.readFileSync(n.file), route = "/api/projects/" + f.p.id;
    assert.equal((await f.request("POST", route + "/trash", {})).status, 200);
    const journalFile = path.join(f.dir, "data", "session-trash", f.p.trash.operationId + ".json"), unlink = fs.unlinkSync;
    fs.unlinkSync = function(file, ...args) { if (path.resolve(file) === journalFile) throw Object.assign(Error("SYNTHETIC_INTERRUPT_BEFORE_JOURNAL_UNLINK"), { code: "EPERM" }); return unlink.call(this, file, ...args); };
    let interrupted; try { interrupted = await f.request("POST", route + "/" + operation, {}); } finally { fs.unlinkSync = unlink; }
    assert.equal(interrupted.status, 500, JSON.stringify(interrupted.body));
    const journal = JSON.parse(fs.readFileSync(journalFile)); assert.equal(journal.status, operation === "restore" ? "restored" : "purged");
    if (operation === "restore") { assert.deepEqual(fs.readFileSync(n.file), bytes); assert.equal(f.relay.store.state.projects[f.p.id].trashedAt, null); assert.ok(f.relay.store.state.sessions[n.session.id]); }
    else { assert.equal(fs.existsSync(n.file), false); assert.equal(f.relay.store.state.projects[f.p.id], undefined); assert.equal(f.relay.store.state.sessions[n.session.id], undefined); }
    assert.equal((await f.request("POST", "/api/sessions", { project: f.project, engine: "codex" })).status, 409);
    await f.restart(); assert.equal(fs.existsSync(journalFile), false); assert.deepEqual(fs.readdirSync(path.join(f.dir, "data", "session-trash")), []);
    const created = await f.request("POST", "/api/sessions", { project: f.project, engine: "codex" }); assert.equal(created.status, 201, created.body.error); assert.equal(created.body.project, f.project); assert.ok(f.relay.store.state.sessions[created.body.id]);
    if (operation === "restore") { assert.deepEqual(fs.readFileSync(n.file), bytes); assert.ok(f.relay.store.state.sessions[n.session.id]); }
    else { assert.equal(fs.existsSync(n.file), false); assert.equal(f.relay.store.state.sessions[n.session.id], undefined); }
    assert.equal(fs.readFileSync(path.join(f.project, "source.js"), "utf8"), "KEEP_SOURCE");
  }
});
test("permanent session DELETE requires exact same Origin and actual local Host port and rejects query before mutation", async t => {
  const f = await fixture(t), n = await f.native(), route = "/api/sessions/" + n.session.id, nativeBytes = fs.readFileSync(n.file);
  f.relay.saveNow(); f.relay.saveNow();
  const before = JSON.stringify(f.relay.store.state), stateFiles = ["state.json", "state.json.last-good"].map(name => path.join(f.dir, "data", name)), savedBytes = stateFiles.map(file => fs.readFileSync(file));
  const assertUnchanged = () => { assert.deepEqual(fs.readFileSync(n.file), nativeBytes); assert.equal(JSON.stringify(f.relay.store.state), before); assert.ok(f.relay.store.state.sessions[n.session.id]); for (let i = 0; i < stateFiles.length; i++) assert.deepEqual(fs.readFileSync(stateFiles[i]), savedBytes[i]); assert.deepEqual(fs.readdirSync(path.join(f.dir, "data", "session-trash")), []); };
  for (const headers of [{ Origin: undefined }, { Origin: "null" }, { Origin: "http://127.0.0.1:1" }, { Origin: "https://example.invalid" }, { Origin: "http://localhost:" + new URL(f.base).port }, { Host: "127.0.0.1:1", Origin: "http://127.0.0.1:1" }]) {
    const blocked = await f.request("DELETE", route, undefined, headers); assert.equal(blocked.status, 403, JSON.stringify({ headers, body: blocked.body })); assertUnchanged();
  }
  const queried = await f.request("DELETE", route + "?confirm=true"); assert.equal(queried.status, 400, JSON.stringify(queried.body)); assertUnchanged();
  const deleted = await f.request("DELETE", route); assert.equal(deleted.status, 200, deleted.body.error); assert.equal(deleted.body.nativeSessionsDeleted, 1); assert.equal(fs.existsSync(n.file), false); assert.equal(f.relay.store.state.sessions[n.session.id], undefined);
  for (const file of stateFiles) assert.equal(fs.readFileSync(file, "utf8").includes("MH_SECRET_BODY"), false);
  assert.equal(fs.readFileSync(path.join(f.project, "source.js"), "utf8"), "KEEP_SOURCE");
});
