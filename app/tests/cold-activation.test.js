"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createStore, emptyState, fileOf, lastGoodOf, migrateSession, migrateState } = require("../lib/store");

const now = Date.parse("2026-12-16T08:00:00.000Z");
const ago = ms => new Date(now - ms).toISOString();
function session(id, elapsed = 3600000, fields = {}) {
  return migrateSession({ id, engine: "codex", title: id, createdAt: ago(elapsed), updatedAt: ago(0),
    lastActivityAt: ago(elapsed), messages: [{ id: "a", engine: "codex", role: "agent",
      status: "completed", text: "答复", createdAt: ago(elapsed) }], ...fields });
}

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mh-cold-activate-"));
  let store, syncs = 0;
  const io = { ...fs, fsyncSync(fd) { syncs++; return fs.fsyncSync(fd); } };
  const close = () => { store?.close(); store = null; };
  t.after(() => {
    close();
    const real = fs.realpathSync(dir);
    assert.equal(path.dirname(real), fs.realpathSync(os.tmpdir()));
    assert.match(path.basename(real), /^mh-cold-activate-/);
    fs.rmSync(real, { recursive: true, force: true });
  });
  return {
    dir, close, syncs: () => syncs, raw: () => JSON.parse(fs.readFileSync(fileOf(dir), "utf8")),
    open(opts = {}) {
      close();
      syncs = 0;
      return store = createStore(dir, { deferWrites: true, now: () => now, persistenceFs: io, ...opts });
    },
  };
}

test("a pinned, settled history can move out after an hour without affecting the pin or a hot group lane", t => {
  const f = fixture(t), store = f.open();
  store.state.sessions = {
    pinned: session("pinned", 3600000, { pinned: true, groupLanes: { member: "lane" } }),
    lane: session("lane", 3599999, { parentSessionId: "pinned", groupLane: { parentSessionId: "pinned", memberId: "member" } }),
    busy: session("busy", 7200000, { busy: true }),
    pending: session("pending", 7200000),
    waiting: session("waiting", 7200000),
    stopped: session("stopped", 7200000, { stopState: "unconfirmed" }),
  };
  store.state.sessions.waiting.messages[0].approvals = [{ status: "pending" }];
  store.state.tasks.q = { id: "q", sessionId: "pending", status: "queued" };
  store.activate();
  const { sessions } = f.raw();
  assert.equal(sessions.pinned.pinned, true);
  assert.equal(sessions.pinned._bodyV1?.count, 1);
  for (const id of ["lane", "busy", "waiting", "pending", "stopped"]) assert.equal(sessions[id].messages.length, 1);
  assert.equal(f.open().state.sessions.pinned.messages[0].text, "答复");
});

for (const native of [false, true]) test("clean activation keeps the main, backup and cold bodies untouched " +
    (native ? "(incremental writer)" : "(plain writer)"), t => {
  const f = fixture(t), first = f.open();
  first.state.sessions = { cold: session("cold"), hot: session("hot", 0) };
  first.activate();
  assert.ok(f.syncs() >= 2);
  first.state.settings.theme = "dark";
  first.save();
  const old = fs.readFileSync(lastGoodOf(f.dir));
  const main = fs.readFileSync(fileOf(f.dir));
  const next = f.open(native ? { persistenceFs: undefined } : {});
  assert.equal(next.persistenceHealth().writable, false);
  assert.deepEqual(next.activate(), { persisted: true, unchanged: true });
  assert.equal(next.persistenceHealth().writable, true);
  assert.equal(f.syncs(), 0);
  assert.ok(next.sessionBodySize(next.state.sessions.cold) > 0);
  assert.deepEqual(fs.readFileSync(fileOf(f.dir)), main);
  assert.deepEqual(fs.readFileSync(lastGoodOf(f.dir)), old);
  next.state.settings.theme = "light";
  next.save();
  assert.equal(f.raw().settings.theme, "light");
  assert.deepEqual(fs.readFileSync(lastGoodOf(f.dir)), main);
});

test("in-place edits before activation still persist even when size and session rev do not change", t => {
  const f = fixture(t), first = f.open();
  first.state.sessions.hot = session("hot", 0);
  first.activate();
  const next = f.open();
  next.state.sessions.hot.messages[0].text = "变更";
  assert.equal(next.save().deferred, true);
  assert.equal(f.syncs(), 0);
  next.activate();
  assert.equal(f.syncs(), 1);
  assert.equal(f.raw().sessions.hot.messages[0].text, "变更");
});

test("startup checks message times once per session, regardless of task order and invalid or tied timestamps", () => {
  const state = emptyState();
  let reads = 0;
  const sameInstant = "2026-12-16T16:00:00+08:00";
  function add(id, stamps, lastActivityAt) {
    const row = state.sessions[id] = session(id, 4000);
    row.lastActivityAt = lastActivityAt;
    Object.defineProperty(row.messages[0], "createdAt", { get() { reads++; return ago(1000); } });
    for (const [index, finishedAt] of stamps.entries()) {
      const key = id + index;
      state.tasks[key] = { id: key, sessionId: id, status: "completed", executionEnded: true, finishedAt };
    }
  }
  const stamps = [ago(3000), "invalid", sameInstant, ...Array(60).fill(ago(500))];
  add("forward", stamps, ago(2000));
  add("reverse", stamps.toReversed(), ago(2000));
  add("legacy", [ago(1000), ago(2000)]);
  add("tied", [ago(0)], sameInstant);
  add("none", [null, "invalid"], null);
  const { sessions } = migrateState(state);
  assert.equal(sessions.forward.lastActivityAt, ago(0));
  assert.equal(sessions.reverse.lastActivityAt, ago(0));
  assert.equal(sessions.legacy.lastActivityAt, ago(1000));
  assert.equal(sessions.tied.lastActivityAt, sameInstant);
  assert.equal(sessions.none.lastActivityAt, null);
  assert.equal(reads, 4, "the invalid-only session needs no message pass");
});

test("completed tasks on a cold session stay lazy and do not advance UI activity on reload", t => {
  const f = fixture(t), first = f.open();
  first.state.sessions.cold = session("cold", 7200000);
  first.state.tasks.done = { id: "done", sessionId: "cold", status: "completed", executionEnded: true, finishedAt: ago(7300000) };
  first.activate();
  const next = f.open();
  assert.ok(next.sessionBodySize(next.state.sessions.cold) > 0);
  assert.equal(next.state.sessions.cold.lastActivityAt, ago(7200000));
  assert.deepEqual(next.activate(), { persisted: true, unchanged: true });
  assert.ok(next.sessionBodySize(next.state.sessions.cold) > 0);
});

test("activation persists interrupted work and migration, and repairs a malformed main from backup", t => {
  const f = fixture(t), state = emptyState();
  state.sessions.live = session("live", 0, { busy: true, executionMode: "read-only" });
  state.sessions.live.messages[0].status = "streaming";
  fs.writeFileSync(fileOf(f.dir), JSON.stringify(state));
  f.open().activate();
  const row = f.raw().sessions.live;
  assert.equal(f.syncs(), 1);
  assert.equal(row.busy, false);
  assert.equal(row.executionMode, "project");
  assert.equal(row.messages[0].status, "interrupted");
  f.close();
  const good = fs.readFileSync(fileOf(f.dir));
  fs.writeFileSync(lastGoodOf(f.dir), good);
  fs.writeFileSync(fileOf(f.dir), "{");
  f.open().activate();
  assert.equal(f.syncs(), 1);
  assert.equal(f.raw().sessions.live.busy, false);
  assert.deepEqual(fs.readFileSync(lastGoodOf(f.dir)), good);
});
