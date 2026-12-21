"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const { tmpDir } = require("./helpers");
const { normalizeSettings, migrateSession, migrateState, createStore, loadState, fileOf, touchSession } = require("../lib/store");

const OLD = "2026-10-10T08:00:00.000Z";
const NOW = "2026-10-13T01:00:00.000Z";

test("concurrency settings default to 4 and normalize limits between 1 and 32", () => {
  assert.equal(normalizeSettings({}).maxConcurrentTasks, 4);
  assert.equal(normalizeSettings({}).maxConcurrentPerEngine, 4);
  assert.equal(normalizeSettings({ maxConcurrentTasks: 2 }).maxConcurrentTasks, 2);
  assert.equal(normalizeSettings({ maxConcurrentTasks: 30 }).maxConcurrentTasks, 30);
  assert.equal(normalizeSettings({ maxConcurrentTasks: 33 }).maxConcurrentTasks, 32);
  assert.equal(normalizeSettings({ maxConcurrentPerEngine: 33 }).maxConcurrentPerEngine, 32);
  assert.equal(normalizeSettings({ maxConcurrentPerEngine: "2" }).maxConcurrentPerEngine, 2);
  assert.equal(normalizeSettings({ maxConcurrentTasks: -1, maxConcurrentPerEngine: "invalid" }).maxConcurrentTasks, 4);
  assert.equal(normalizeSettings({ maxConcurrentPerEngine: "invalid" }).maxConcurrentPerEngine, 4);
});

test("UI changes increment revision without advancing last activity", () => {
  const session = { id: "s", rev: 4, lastActivityAt: OLD };
  session.draft = "new draft"; touchSession(session, { now: NOW });
  session.scrollTop = 120; touchSession(session, { now: NOW });
  session.pinned = true; touchSession(session, { now: NOW });
  assert.equal(session.rev, 7);
  assert.equal(session.updatedAt, NOW);
  assert.equal(session.lastActivityAt, OLD);
  touchSession(session, { now: NOW, activity: true });
  assert.equal(session.rev, 8);
  assert.equal(session.lastActivityAt, NOW);
});

test("legacy message migration does not fabricate message times or UI activity", () => {
  const messages = [{ id: "u", role: "user", text: "legacy" }, { id: "a", role: "agent", status: "completed", text: "legacy reply" }];
  const session = migrateSession({ id: "s", messages, updatedAt: NOW, rev: -1 });
  assert.equal(session.rev, 0);
  assert.equal(session.lastActivityAt, null);
  for (const msg of session.messages) {
    assert.equal(Object.hasOwn(msg, "createdAt"), false);
    assert.equal(Object.hasOwn(msg, "startedAt"), false);
    assert.equal(Object.hasOwn(msg, "finishedAt"), false);
  }
});

test("migration derives last activity only from existing message and task times", () => {
  const middle = "2026-10-11T08:00:00.000Z";
  const state = migrateState({
    sessions: { s: { id: "s", messages: [{ role: "user", createdAt: OLD }, { role: "agent", createdAt: OLD, finishedAt: middle }], updatedAt: NOW } },
    tasks: { t: { id: "t", sessionId: "s", status: "completed", finishedAt: "2026-10-12T08:00:00.000Z" } },
  }, { now: () => NOW });
  assert.equal(state.sessions.s.lastActivityAt, "2026-10-12T08:00:00.000Z");
  assert.equal(state.sessions.s.messages[1].finishedAt, middle);
});

test("orphan pending approvals become expired on restart with system provenance", () => {
  const state = migrateState({ sessions: {
    s: { id: "s", rev: 3, messages: [{ id: "a", role: "agent", status: "interrupted", approvals: [
      { id: "p", status: "pending", reason: "需要运行 npm test" }, { id: "accepted", status: "accepted", decidedBy: "user" },
    ] }] },
  } }, { now: () => NOW });
  const approvals = state.sessions.s.messages[0].approvals;
  assert.equal(approvals[0].status, "expired");
  assert.equal(approvals[0].decisionReason, "restart");
  assert.equal(approvals[0].reason, "需要运行 npm test");
  assert.equal(approvals[0].decidedBy, "system");
  assert.equal(approvals[1].status, "accepted");
  assert.equal(approvals[1].decidedBy, "user");
  assert.equal(state.sessions.s.rev, 4);
});

test("restart interrupts streaming replies even when an immediate handoff card follows them", () => {
  const state = migrateState({ sessions: {
    s: { id: "s", busy: true, messages: [
      { id: "a", role: "agent", status: "streaming", approvals: [{ id: "p", status: "pending" }] },
      { id: "h", role: "handoff", text: "queued handoff" },
    ] },
  }, tasks: { t: { id: "t", sessionId: "s", status: "running" } } }, { now: () => NOW });
  assert.equal(state.sessions.s.busy, false);
  assert.equal(state.sessions.s.messages[0].status, "interrupted");
  assert.equal(state.sessions.s.messages[0].approvals[0].status, "expired");
  assert.equal(state.sessions.s.lastActivityAt, null);
  assert.equal(state.sessions.s.messages[0].finishedAt, undefined);
  assert.equal(state.tasks.t.finishedAt, NOW);
});

test("loading legacy state preserves unknown message times and does not rewrite the file", () => {
  const dir = tmpDir("activity-legacy");
  const raw = JSON.stringify({ sessions: { s: { id: "s", messages: [{ role: "user", text: "legacy" }] } } });
  fs.writeFileSync(fileOf(dir), raw);
  const state = loadState(dir, { now: () => NOW });
  assert.equal(state.sessions.s.messages[0].createdAt, undefined);
  assert.equal(state.sessions.s.lastActivityAt, null);
  assert.equal(fs.readFileSync(fileOf(dir), "utf8"), raw);
});

test("store touchSession inherits an injected clock and persists revision and activity", () => {
  const dir = tmpDir("activity-clock");
  const store = createStore(dir, { now: () => new Date(NOW) });
  store.state.sessions.s = { id: "s", messages: [], rev: 0 };
  store.touchSession(store.state.sessions.s, { activity: true });
  store.save();
  const state = loadState(dir, { now: () => NOW });
  assert.equal(state.sessions.s.updatedAt, NOW);
  assert.equal(state.sessions.s.lastActivityAt, NOW);
  assert.equal(state.sessions.s.rev, 1);
});
