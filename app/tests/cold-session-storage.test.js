"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createStore, emptyState, fileOf, lastGoodOf, loadState } = require("../lib/store");
const { localSessionSummary, remoteSessionSummary } = require("../lib/session-summary");

const NOW = "2026-12-15T12:00:00.000Z";
const OLD = "2026-11-01T12:00:00.000Z";
const raw = file => JSON.parse(fs.readFileSync(file, "utf8"));
const body = (root, id = "s_archive") => path.join(root, "sessions", id + ".json");
const row = (id = "s_archive", extra = {}) => ({
  id, title: "Sample", archived: true, rev: 1, engine: "codex", createdAt: OLD, updatedAt: NOW,
  messages: [
    { id: "q", role: "user", text: "问题" },
    { id: "a", role: "agent", memberId: "m", engine: "codex", status: "completed", text: "**答复**" },
  ], ...extra,
});

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mh-cold-test-"));
  let store;
  async function close() {
    if (!store) return;
    try { await store.closeDeferred(); } finally { store.close(); store = null; }
  }
  t.after(async () => {
    await close();
    assert.equal(path.dirname(fs.realpathSync(root)), fs.realpathSync(os.tmpdir()));
    assert.match(path.basename(root), /^mh-cold-test-/);
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, close, open(options) {
    assert.ok(!store);
    store = createStore(root, { now: () => NOW, incrementalDeferredSnapshot: true, ...options });
    return store;
  } };
}

test("legacy inline state splits settled history but leaves active, pending and empty sessions inline", t => {
  const { root, open } = fixture(t);
  const legacy = emptyState();
  const rows = [row(), row("s_idle", { archived: false, updatedAt: OLD }), row("s_new", { archived: false }),
    row("s_empty", { messages: [] }), row("s_queued")];
  legacy.sessions = Object.fromEntries(rows.map(s => [s.id, s]));
  fs.writeFileSync(fileOf(root), JSON.stringify(legacy));
  const store = open();
  const sessions = store.state.sessions;
  sessions.s_busy = row("s_busy", { busy: true });
  sessions.s_wait = row("s_wait");
  sessions.s_wait.messages[1].approvals = [{ status: "pending" }];
  store.state.tasks.task = { id: "task", sessionId: "s_queued", status: "queued" };
  store.save();
  const disk = raw(fileOf(root)).sessions;
  for (const id of ["s_archive", "s_idle"]) {
    assert.ok(disk[id]._bodyV1);
    assert.ok(!Object.hasOwn(disk[id], "messages"));
    assert.equal(raw(body(root, id)).messages[1].text, "**答复**");
  }
  for (const id of ["s_empty", "s_new", "s_busy", "s_wait", "s_queued"]) {
    assert.deepEqual(disk[id].messages, sessions[id].messages);
  }
  assert.deepEqual(raw(lastGoodOf(root)).sessions, legacy.sessions);
});

test("directory projections, worker saves and read-only search keep restored bodies cold", async t => {
  const f = fixture(t);
  const store = f.open();
  store.state.sessions.s_archive = row("s_archive", { originalTask: "initial full prompt" });
  await store.saveDeferred();
  assert.ok(!Object.hasOwn(raw(fileOf(f.root)).sessions.s_archive, "originalTask"));
  await f.close();
  const next = f.open();
  const session = next.state.sessions.s_archive;
  const bytes = fs.statSync(body(f.root)).size;
  assert.equal(next.sessionBodySize(session), bytes);
  const local = localSessionSummary(session);
  const remote = remoteSessionSummary(session);
  assert.equal(local._messageCount, 2);
  assert.equal(local._lastAgent.id, "a");
  assert.deepEqual(local._memberIds, ["m"]);
  assert.equal(remote.messages[0].text, "答复");
  await assert.rejects(next.readSessionMessages(session, { signal: AbortSignal.abort() }), { name: "AbortError" });
  const messages = await next.readSessionMessages(session);
  assert.equal(messages[0].text, "问题");
  assert.equal(next.sessionBodySize(session), bytes);
  next.save();
  await next.saveDeferred();
  assert.equal(next.sessionBodySize(session), bytes);
  assert.deepEqual(session.messages, messages);
  assert.equal(session.originalTask, "initial full prompt");
  assert.equal(next.sessionBodySize(session), null);
  assert.deepEqual(localSessionSummary(session), local);
  assert.deepEqual(remoteSessionSummary(session), remote);
  assert.equal(Object.hasOwn(session, "_bodyV1"), false);
});

test("a cold group mirror and its hot lane restore independently across a lane temperature change", async t => {
  const { root, open } = fixture(t);
  const store = open();
  const source = { ...row().messages[1], taskId: "task", execution: { items: [{ id: "op", title: "scan", type: "read", status: "completed" }] },
    tools: [{ id: "op", kind: "read", summary: "scan", detail: "", status: "done" }] };
  const mirror = { ...structuredClone(source), id: "mirror", laneSessionId: "lane", laneMessageId: "a" };
  const parent = row("parent", { groupLanes: { m: "lane" }, messages: [mirror] });
  const lane = row("lane", { archived: false, parentSessionId: "parent", groupLane: { parentSessionId: "parent", memberId: "m" }, messages: [source] });
  store.state.sessions = { parent, lane };
  for (const coldLane of [false, true]) {
    lane.archived = coldLane;
    parent.archived = !coldLane;
    store.touchSession(parent);
    store.touchSession(lane);
    await store.saveDeferred();
    const disk = raw(fileOf(root)).sessions;
    assert.ok(disk[coldLane ? "lane" : "parent"]._bodyV1);
    const restored = loadState(root).sessions;
    assert.deepEqual(restored.parent.messages[0].tools, source.tools);
    assert.deepEqual(restored.lane.messages[0].execution, source.execution);
    restored.parent.messages[0].execution.items[0].title = "changed";
    assert.equal(restored.lane.messages[0].execution.items[0].title, "scan");
  }
});

test("a cold body edit has independent main and last-good generations even after restart", async t => {
  const f = fixture(t), store = f.open();
  store.state.sessions.s_archive = row();
  store.save();
  await f.close();
  const next = f.open(), session = next.state.sessions.s_archive;
  session.messages[0].text = "追问";
  next.touchSession(session);
  await next.saveDeferred();
  assert.equal(loadState(f.root).sessions.s_archive.messages[0].text, "追问");
  await f.close();
  fs.writeFileSync(fileOf(f.root), "{");
  const health = {};
  const backup = loadState(f.root, {}, health);
  assert.equal(health.mainRejected, true);
  assert.equal(backup.sessions.s_archive.messages[0].text, "问题");
});

test("re-archiving at the same revision recreates the body after both inline heads replaced it", async t => {
  const { root, open } = fixture(t), store = open();
  const session = row();
  store.state.sessions.s_archive = session;
  store.save();
  session.archived = false;
  store.save();
  assert.ok(fs.existsSync(body(root)), "last-good still needs the archived body");
  await store.saveDeferred();
  for (const file of [fileOf(root), lastGoodOf(root)]) assert.deepEqual(raw(file).sessions.s_archive.messages, session.messages);
  assert.equal(fs.existsSync(body(root)), false);
  session.archived = true;
  store.save();
  const head = raw(fileOf(root)).sessions.s_archive;
  assert.equal(head.rev, 1);
  assert.ok(head._bodyV1);
  assert.deepEqual(loadState(root).sessions.s_archive.messages, session.messages);
});

test("cleanup EIO after installing B does not let retry C discard the recovery generation B", async t => {
  const f = fixture(t);
  let fail = false, injected = 0;
  const store = f.open({ persistenceFs: { ...fs, unlinkSync(file) {
    if (fail && /^s_other\.[a-f0-9]{64}\.json$/.test(path.basename(file))) {
      injected++;
      throw Object.assign(new Error("simulated cleanup failure"), { code: "EIO" });
    }
    return fs.unlinkSync(file);
  } } });
  const target = row(), other = row("s_other");
  target.messages[0].text = "A";
  store.state.sessions = { s_archive: target, s_other: other };
  store.save();
  other.messages[0].text = "changed";
  store.touchSession(other);
  store.save();
  fail = true;
  target.messages[0].text = "B";
  store.touchSession(target);
  assert.throws(() => store.save(), { code: "STORE_DURABILITY_FAILED" });
  assert.equal(injected, 1);
  assert.equal(loadState(f.root).sessions.s_archive.messages[0].text, "B");
  const committedB = raw(fileOf(f.root)).sessions.s_archive._bodyV1;
  fail = false;
  target.messages[0].text = "C";
  store.touchSession(target);
  store.retrySave();
  assert.equal(loadState(f.root).sessions.s_archive.messages[0].text, "C");
  assert.deepEqual(raw(lastGoodOf(f.root)).sessions.s_archive._bodyV1, committedB);
  await f.close();
  fs.writeFileSync(fileOf(f.root), "{");
  assert.equal(loadState(f.root).sessions.s_archive.messages[0].text, "B");
});

test("an unavailable migrated body protects the last inline backup while unrelated saves continue", async t => {
  const f = fixture(t), legacy = emptyState();
  legacy.sessions = { s_archive: row(), s_hot: row("s_hot", { archived: false }) };
  fs.writeFileSync(fileOf(f.root), JSON.stringify(legacy));
  f.open().save();
  assert.ok(raw(fileOf(f.root)).sessions.s_archive._bodyV1);
  await f.close();
  const file = body(f.root);
  fs.renameSync(file, file + ".hold");
  const next = f.open(), { s_archive, s_hot } = next.state.sessions;
  // Backend activation persists before the first detail request.
  next.save();
  assert.ok(next.sessionBodySize(s_archive) > 0);
  assert.deepEqual(raw(lastGoodOf(f.root)).sessions.s_archive.messages, legacy.sessions.s_archive.messages);
  assert.throws(() => s_archive.messages, { code: "SESSION_BODY_UNAVAILABLE" });
  for (const action of ["save", "saveDeferred"]) {
    s_hot.messages[0].text = action;
    next.touchSession(s_hot);
    await next[action]();
    assert.equal(next.persistenceHealth().writable, true);
    assert.equal(raw(fileOf(f.root)).sessions.s_hot.messages[0].text, action);
    assert.deepEqual(raw(lastGoodOf(f.root)).sessions.s_archive.messages, legacy.sessions.s_archive.messages);
  }
  fs.renameSync(file + ".hold", file);
  assert.equal(s_archive.messages[0].text, "问题");
});

test("a restart retains the previous shard until the next backup rotation and leaves unowned files alone", async t => {
  const f = fixture(t), store = f.open(), session = row();
  store.state.sessions.s_archive = session;
  store.save();
  const hash = raw(fileOf(f.root)).sessions.s_archive._bodyV1.sha256;
  const previous = body(f.root, "s_archive." + hash);
  const unrelated = body(f.root, "s_unowned." + hash);
  session.messages[0].text = "new generation";
  store.touchSession(session);
  store.save();
  assert.equal(raw(lastGoodOf(f.root)).sessions.s_archive._bodyV1.sha256, hash);
  assert.equal(raw(previous).messages[0].text, "问题");
  await f.close();
  fs.writeFileSync(unrelated, "not a store-owned body", { flag: "wx" });
  const next = f.open();
  assert.ok(fs.existsSync(previous));
  next.save();
  assert.equal(fs.existsSync(previous), false);
  assert.equal(fs.readFileSync(unrelated, "utf8"), "not a store-owned body");
  assert.equal(loadState(f.root).sessions.s_archive.messages[0].text, "new generation");
});

for (const failAt of ["body", "main"]) {
  test("a failed " + failAt + " commit leaves the previous body recoverable until explicit retry", t => {
    const { root, open } = fixture(t);
    let fail = false;
    const store = open({ persistenceFs: { ...fs, renameSync(from, to) {
      const target = failAt === "main" ? to === fileOf(root) : path.dirname(to) === path.dirname(body(root));
      if (fail && target) throw Object.assign(new Error("simulated disk full"), { code: "ENOSPC" });
      return fs.renameSync(from, to);
    } } });
    const session = row();
    store.state.sessions.s_archive = session;
    store.save();
    session.messages[0].text = "追问";
    store.touchSession(session);
    fail = true;
    assert.throws(() => store.save(), { code: "STORE_DURABILITY_FAILED" });
    assert.equal(store.persistenceHealth().writable, false);
    assert.equal(loadState(root).sessions.s_archive.messages[0].text, "问题");
    fail = false;
    store.retrySave();
    assert.equal(loadState(root).sessions.s_archive.messages[0].text, "追问");
    assert.equal(store.persistenceHealth().writable, true);
  });
}

test("a missing or same-length corrupted shard never resolves as empty history and can be repaired", async t => {
  const f = fixture(t), store = f.open();
  store.state.sessions.s_archive = row();
  store.save();
  await f.close();
  const next = f.open(), session = next.state.sessions.s_archive;
  const file = body(f.root), original = fs.readFileSync(file, "utf8");
  fs.renameSync(file, file + ".hold");
  const unavailable = { code: "SESSION_BODY_UNAVAILABLE", statusCode: 503 };
  await assert.rejects(next.readSessionMessages(session), unavailable);
  assert.throws(() => session.messages, unavailable);
  const edited = original.replace("问题", "追问");
  assert.notEqual(edited, original);
  assert.equal(Buffer.byteLength(edited), Buffer.byteLength(original));
  fs.writeFileSync(file, edited);
  assert.throws(() => session.messages, unavailable);
  await assert.rejects(next.readSessionMessages(session), unavailable);
  fs.writeFileSync(file, original);
  assert.equal(session.messages[0].text, "问题");
});

test("purge removes all generations after both heads commit, preserving unrelated shards", async t => {
  const { root, open } = fixture(t);
  const store = open();
  const target = row();
  store.state.sessions = { s_archive: target, s_archive2: row("s_archive2") };
  store.save();
  target.messages[0].text = "追问";
  store.touchSession(target);
  await store.saveDeferred();
  delete store.state.sessions.s_archive;
  store.saveAfterDeletion(["s_archive"]);
  for (const file of [fileOf(root), lastGoodOf(root)]) {
    assert.equal(raw(file).sessions.s_archive, undefined);
    assert.ok(raw(file).sessions.s_archive2._bodyV1);
  }
  assert.ok(!fs.readdirSync(path.dirname(body(root))).some(name => name.startsWith("s_archive.")));
  assert.equal(loadState(root).sessions.s_archive2.messages[0].text, "问题");
});

test("failed purge keeps the still-referenced body and retry completes both heads and cleanup", t => {
  const { root, open } = fixture(t);
  let fail = false;
  const store = open({ persistenceFs: { ...fs, renameSync(from, to) {
    if (fail && to === fileOf(root)) throw Object.assign(new Error("simulated disk full"), { code: "ENOSPC" });
    return fs.renameSync(from, to);
  } } });
  store.state.sessions.s_archive = row();
  store.save();
  delete store.state.sessions.s_archive;
  fail = true;
  assert.throws(() => store.saveAfterDeletion(["s_archive"]), { code: "STORE_DURABILITY_FAILED" });
  assert.equal(loadState(root).sessions.s_archive.messages[0].text, "问题");
  fail = false;
  store.retrySave();
  for (const file of [fileOf(root), lastGoodOf(root)]) assert.deepEqual(raw(file).sessions, {});
  assert.equal(fs.existsSync(body(root)), false);
});

test("the session storage directory cannot be redirected through a junction or symlink", t => {
  const { root, open } = fixture(t);
  const store = open();
  const other = path.join(root, "synthetic-other");
  fs.mkdirSync(other);
  fs.symlinkSync(other, path.dirname(body(root)), process.platform === "win32" ? "junction" : "dir");
  store.state.sessions.s_archive = row();
  assert.throws(() => store.save(), { code: "STORE_DURABILITY_FAILED" });
  assert.deepEqual(fs.readdirSync(other), []);
});

test("a foreign JSON file with a matching session name is never collected or replaced", t => {
  const { root, open } = fixture(t), store = open();
  const session = row("s_archive", { archived: false });
  store.state.sessions.s_archive = session;
  fs.mkdirSync(path.dirname(body(root)), { recursive: true });
  const unrelated = JSON.stringify({ version: 1, id: session.id, messages: [] });
  fs.writeFileSync(body(root), unrelated);
  store.save();
  assert.equal(fs.readFileSync(body(root), "utf8"), unrelated);
  session.archived = true;
  assert.throws(() => store.save(), { code: "STORE_DURABILITY_FAILED" });
  assert.equal(fs.readFileSync(body(root), "utf8"), unrelated);
  assert.deepEqual(raw(fileOf(root)).sessions.s_archive.messages, session.messages);
});

test("a resident body repairs a missing cached file and updates a nested steer receipt", t => {
  const { root, open } = fixture(t), store = open();
  const session = row();
  session.messages[0].groupSteerDeliveries = { m: { state: "accepted" } };
  store.state.sessions.s_archive = session;
  store.save();
  fs.renameSync(body(root), body(root) + ".hold");
  store.save();
  assert.deepEqual(loadState(root).sessions.s_archive.messages, session.messages);
  session.messages[0].groupSteerDeliveries.n = { state: "accepted" };
  store.save();
  assert.deepEqual(loadState(root).sessions.s_archive.messages, session.messages);
});

test("a prepared but late stream cannot resurrect a purged body or either snapshot reference", async t => {
  const { root, open } = fixture(t);
  let prepared, release;
  const staging = new Promise(resolve => { prepared = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const store = open({ async snapshotStager({ file, state, tag }) {
    const temporary = file + ".tmp-" + tag;
    fs.writeFileSync(temporary, JSON.stringify(state), { flag: "wx" });
    prepared();
    await gate;
    return temporary;
  } });
  store.state.sessions.s_archive = row();
  store.save();
  const saving = store.saveDeferred();
  try {
    await Promise.race([staging, saving]);
    delete store.state.sessions.s_archive;
    store.saveAfterDeletion(["s_archive"]);
  } finally { release(); }
  assert.equal((await saving).superseded, true);
  for (const file of [fileOf(root), lastGoodOf(root)]) assert.deepEqual(raw(file).sessions, {});
  assert.equal(fs.existsSync(body(root)), false);
});

test("real loopback session listing stays lazy and GET /:id loads only the requested history", async t => {
  const f = fixture(t), store = f.open();
  store.state.sessions = { s_archive: row(), s_other: row("s_other") };
  Object.assign(store.state.sessions.s_archive.messages[1], {
    confirmedModel: "synthetic", usage: { inputTokens: 4, outputTokens: 2, totalTokens: 6 },
    startedAt: OLD, finishedAt: NOW, errorInfo: { httpStatus: 200 },
  });
  store.state.order = ["s_archive", "s_other"];
  store.save();
  await f.close();
  const denied = () => { throw new Error("unexpected live engine or credential access"); };
  const child = require("node:child_process");
  for (const method of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]) {
    t.mock.method(child, method, denied);
  }
  const { createRelay } = require("../lib/relay");
  const { createAppServer } = require("../lib/http");
  const vault = require("../lib/model-sources").createMemoryVault();
  vault.get = denied;
  const home = path.join(f.root, "empty-home");
  const relay = createRelay({
    dataDir: f.root, noModelCalls: true, artifactTimer: false, schedules: { timer: false }, projectMenu: { timer: false },
    libraryHome: home, skillRoots: [], mcpSources: [], integrationEnv: {}, modelSourceVault: vault, antigravityAccountVault: vault,
    resolveEngines: () => [], createCodex: denied, createPi: denied, createGrok: denied,
    harnessScanner: { peek: () => [], scanHarnessesAsync: async () => [], subscribe: () => () => {},
      status: () => ({ scanning: false }), readLocalAuthAsync: denied, async close() {} },
    nativeHistory: { home, roots: { codex: [], grok: [], claude: [], kimi: [], kimi2: [], pi: [], dsh: [] } },
    git: { run: denied }, managedBrowserOptions: { profileRoot: path.join(f.root, "mock-browser") },
  });
  let server;
  try {
    server = createAppServer({ relay, publicDir: home, port: 0, noModelCalls: true });
    await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
    const port = server.address().port;
    assert.notEqual(port, 8809);
    const request = async suffix => {
      const url = "http://127.0.0.1:" + port + "/api/sessions" + suffix;
      const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(5000) });
      assert.equal(response.status, 200);
      return response;
    };
    const get = async suffix => (await request(suffix)).json();
    const { s_archive, s_other } = relay.store.state.sessions;
    assert.ok(relay.store.sessionBodySize(s_archive) > 0);
    const local = await get("?light=1&summary=local");
    assert.deepEqual(local.summaries.map(s => s._messageCount), [2, 2]);
    const remote = await get("?summary=remote");
    assert.equal(remote.sessions[0].messages[0].text, "答复");
    const usage = async () => (await fetch("http://127.0.0.1:" + port + "/api/usage", {
      signal: AbortSignal.timeout(5000), redirect: "error",
    })).json();
    const baseline = JSON.parse(JSON.stringify(relay.getUsage()));
    assert.deepEqual(await usage(), baseline);
    assert.equal(baseline.totalRequests, 2);
    assert.ok(relay.store.sessionBodySize(s_other) > 0);
    assert.ok(relay.store.sessionBodySize(s_archive) > 0);
    const read = t.mock.method(relay.store, "readSessionMessages");
    assert.deepEqual(await usage(), baseline);
    assert.equal(read.mock.callCount(), 0, "repeat usage query reuses only accounting fields");
    read.mock.restore();
    const search = await get("/search?q=" + encodeURIComponent("问题"));
    assert.equal(search.total, 2);
    assert.deepEqual(search.hits.map(h => h.sessionId).sort(), ["s_archive", "s_other"]);
    assert.deepEqual(search.hits[0].matchRanges, [[0, 2]]);
    assert.ok(relay.store.sessionBodySize(s_archive) > 0);
    const detail = await get("/s_archive");
    assert.equal(detail.messages[0].text, "问题");
    assert.equal(Object.hasOwn(detail, "_bodyV1"), false);
    assert.equal(relay.store.sessionBodySize(s_archive), null);
    assert.ok(relay.store.sessionBodySize(s_other) > 0);
    s_archive.messages[1].usage.totalTokens = 10;
    s_archive.messages[1].usage.inputTokens = 8;
    assert.notDeepEqual(await usage(), baseline, "new live data takes precedence over cached accounting");
    const events = await request("/s_other/events");
    let frame = "";
    for await (const chunk of events.body.pipeThrough(new TextDecoderStream())) {
      frame += chunk;
      if (frame.includes("\n\n")) break;
    }
    const event = JSON.parse(frame.split("\n").find(line => line.startsWith("data:")).slice(5));
    assert.equal(event.session.messages[1].text, "**答复**");
    assert.equal(Object.hasOwn(event.session, "_bodyV1"), false);
    assert.equal(relay.getSession("s_other").messages[1].text, "**答复**");
    assert.equal(relay.store.sessionBodySize(s_other), null);
  } finally {
    if (server?.listening) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
    await relay.close();
  }
});
