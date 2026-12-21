"use strict";
// Scheduler-only synthetic state, virtual wall clock, no Relay boot/auth/model I/O.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { emptyState } = require("../lib/store");
const { createTaskScheduler, applyMessageToTask, lastAgentMessage, continuationText, queueReason } = require("../lib/tasks");

function setup(t, previous) {
  const state = previous || emptyState();
  state.sessions.s ||= { id: "s", engine: "codex", project: "D:/synthetic-recovery", nativeId: "native-original", nativeIds: { codex: "native-original" }, messages: [], draftAttachments: [] };
  let sent = 0;
  const relay = { store: { state, save() {} }, jobs: new Map(), getSession: id => state.sessions[id], canRunTask: () => false,
    async send(id, text, extra) { sent++; const session = state.sessions[id]; session.messages.push({id: "reply-" + extra.taskId, role: "agent", taskId: extra.taskId, status: "completed", executionEnded: true}); return session; } };
  let now = Date.UTC(2026, 9, 31);
  const scheduler = createTaskScheduler(relay, { now: () => now });
  t.after(() => scheduler.close());
  const seed = (id = "original", overrides = {}) => state.tasks[id] = {id, sessionId: "s", engine: "codex", nativeId: "native-original", status: "interrupted", startedAt: "2026-10-30T00:00:00.000Z", createdAt: "2026-10-30T00:00:00.000Z", executionEnded: true,
    input: {text: "WRITE_ONCE_SECRET_ORIGINAL_PROMPT", engine: "codex", model: "synthetic-model", effort: "high", executionMode: "project", attachments: [], skillNames: ["synthetic-skill"], mcpServerNames: ["synthetic-mcp"]}, ...overrides};
  return {state, relay, scheduler, seed, sent: () => sent, setNow: value => now = value};
}

const conflict = err => err.statusCode === 409;
test("resume cannot replay the same vendor-rejected Codex selection, including existing raw replies", t => {
  const h = setup(t);
  const frozen = h.seed("current", { status: "failed", errorCode: "MODEL_UNAVAILABLE" });
  const legacy = h.seed("legacy", { status: "failed", responseMessageId: "legacy-error" });
  h.state.sessions.s.messages.push({id:"legacy-error",role:"agent",taskId:legacy.id,error:JSON.stringify({error:{code:"model_not_found"}})});
  for (const task of [frozen, legacy]) {
    assert.throws(() => h.scheduler.resume(task.id, {}), err => err.statusCode === 409 && err.code === "MODEL_UNAVAILABLE");
    assert.equal(task.resumedBy, undefined);
  }
  assert.equal(Object.keys(h.state.tasks).length, 2);
});
test("two concurrent resume requests and another panel accept only one child", async t => {
  const h = setup(t), parent = h.seed();
  const [a, b] = await Promise.all([Promise.resolve().then(() => h.scheduler.resume(parent.id, {clientRequestId: "mh-resume:original"})), Promise.resolve().then(() => h.scheduler.resume(parent.id, {clientRequestId: "mh-resume:original"}))]);
  const c = h.scheduler.resume(parent.id, {clientRequestId: "another-panel"});
  assert.equal(a.id, b.id); assert.equal(a.id, c.id); assert.equal(parent.resumedBy, a.id);
  assert.equal(Object.keys(h.state.tasks).length, 2); assert.equal(h.sent(), 0);
  assert.equal(parent.status, "interrupted"); assert.equal(a.status, "queued");
  assert.equal(a.input.model, "synthetic-model"); assert.equal(a.input.effort, "high");
  assert.deepEqual(a.input.skillNames, ["synthetic-skill"]); assert.deepEqual(a.input.mcpServerNames, ["synthetic-mcp"]);
  assert.equal(a.input.text.includes(parent.input.text), false);
});

test("same parent with changed intent or key collision rejects without overwriting resumedBy", t => {
  const h = setup(t), p = h.seed(), first = h.scheduler.resume(p.id, {text: "continue tests", clientRequestId: "resume-key"});
  assert.throws(() => h.scheduler.resume(p.id, {text: "repeat writes", clientRequestId: "resume-key"}), conflict);
  assert.equal(p.resumedBy, first.id); assert.equal(Object.keys(h.state.tasks).length, 2);
  const other = h.seed("other");
  assert.throws(() => h.scheduler.resume(other.id, {clientRequestId: "resume-key"}), conflict);
  for (const clientRequestId of [{}, "", "\n", "x".repeat(257)]) assert.throws(() => h.scheduler.resume(other.id, {clientRequestId}), e => e.statusCode === 400);
});

test("persisted continuation is returned even after it finishes, preserving both attempts", t => {
  const h = setup(t), p = h.seed(), child = h.scheduler.resume(p.id, {});
  h.state.tasks[child.id].status = "failed";
  const restarted = setup(t, JSON.parse(JSON.stringify(h.state)));
  assert.equal(restarted.scheduler.resume(p.id, {}).id, child.id);
  assert.equal(restarted.state.tasks[p.id].status, "interrupted");
  assert.equal(Object.keys(restarted.state.tasks).length, 2);
});

test("missing, contradictory or duplicate resumedBy records fail closed", t => {
  for (const shape of ["missing", "foreign", "duplicate"]) {
    const h = setup(t), p = h.seed();
    p.resumedBy = "child";
    if (shape !== "missing") h.seed("child", {resumedFrom: p.id, sessionId: shape === "foreign" ? "other-session" : "s"});
    if (shape === "duplicate") h.seed("child-two", {resumedFrom: p.id});
    assert.throws(() => h.scheduler.resume(p.id, {}), conflict);
  }
});

test("native uncertain execution, live job and changed exact session block recovery", t => {
  for (const mutate of [h => h.state.sessions.s.stopState = "unconfirmed", h => h.state.sessions.s.busy = true, h => h.relay.jobs.set("s", {sessionId: "s"}), h => h.state.tasks.original.executionEnded = null, h => h.state.tasks.original.executionEnded = false, h => h.state.sessions.s.nativeIds.codex = "different-native", h => h.state.tasks.original.nativeId = null]) {
    const h = setup(t), p = h.seed(); mutate(h);
    assert.throws(() => h.scheduler.resume(p.id, {}), conflict);
    assert.equal(Object.keys(h.state.tasks).length, 1);
  }
});

test("never-started recovery creates one immutable child ready for its first execution", t => {
  const h = setup(t), p = h.seed("original", {status: "paused", startedAt: null, nativeId: null});
  const a = h.scheduler.resume(p.id, {}), b = h.scheduler.resume(p.id, {clientRequestId: "other-panel"});
  assert.notEqual(a.id, p.id); assert.equal(a.id, b.id); assert.equal(a.input.text, p.input.text);
  assert.equal(Object.keys(h.state.tasks).length, 2); assert.equal(p.status, "paused");
});

test("started command recovery does not replay command or original prompt", t => {
  const h = setup(t), p = h.seed(); p.input.command = {type: "team-proposal", goal: "old goal"};
  const child = h.scheduler.resume(p.id, {});
  assert.equal(child.input.command, undefined); assert.equal(child.input.skipContextTransfer, true); assert.equal(child.input.text.includes(p.input.text), false);
  assert.match(continuationText(p, {}), /不要重复/);
});

test("SSE subscription reconnects only subscribe and never enqueues or dispatches", async t => {
  const h = setup(t); h.seed(); const writes = [];
  for (let i = 0; i < 3; i++) { const off = h.scheduler.subscribe("original", {write: text => writes.push(text)}); h.scheduler.emitTask(h.state.tasks.original); off(); }
  await Promise.resolve(); assert.equal(writes.length, 3); assert.equal(Object.keys(h.state.tasks).length, 1); assert.equal(h.sent(), 0);
});

test("old messages and partial text cannot complete another attempt or claim unknown execution ended", t => {
  const h = setup(t), parent = h.seed(), child = h.seed("child", {status: "running", resumedFrom: parent.id, responseMessageId: "parent-msg"});
  const old = {id: "parent-msg", role: "agent", taskId: parent.id, status: "completed", text: "old artifact"};
  h.state.sessions.s.messages.push(old);
  assert.equal(lastAgentMessage(h.state.sessions.s, child), null);
  applyMessageToTask(child, h.state.sessions.s, old); assert.equal(child.status, "running");
  applyMessageToTask(child, h.state.sessions.s, {id: "partial", role: "agent", taskId: child.id, status: "streaming", text: "partial"}); assert.equal(child.status, "running");
  applyMessageToTask(child, h.state.sessions.s, {id: "uncertain", role: "agent", taskId: child.id, status: "completed", executionEnded: null}); assert.equal(child.status, "interrupted");
});

test("task API exposes only diagnostic whitelist with unknown fields kept null", t => {
  const h = setup(t), p = h.seed(); p.errorInfo = {category: "rate_limit", httpStatus: 429, retryable: true, retryAt: "2026-10-31T01:00:00Z", attempts: 1, executionEnded: null, headers: {authorization: "SYNTHETIC-NEVER-EXPOSE"}, context: "private"};
  const publicValue = h.scheduler.publicTask(p);
  assert.equal(publicValue.errorInfo.httpStatus, 429); assert.equal(publicValue.errorInfo.executionEnded, null);
  assert.equal(JSON.stringify(publicValue).includes("NEVER-EXPOSE"), false); assert.equal(publicValue.errorInfo.context, undefined);
});


test("unknown persisted native work reserves its session and capacity after restart without locking other same-project sessions", t => {
  const h = setup(t); h.seed(); h.state.sessions.s.stopState = "unconfirmed"; h.state.sessions.s.executionMode = "project";
  h.state.sessions.other = { id: "other", engine: "codex", project: h.state.sessions.s.project };
  const config = {maxConcurrentTasks: 4, maxConcurrentPerEngine: 4};
  assert.equal(queueReason({engine: "codex", executionMode: "project"}, "s", config, [], h.state.sessions).code, "session-busy");
  assert.equal(queueReason({engine: "codex", executionMode: "project"}, "other", config, [], h.state.sessions), null);
  assert.equal(queueReason({engine: "codex", executionMode: "project"}, "other", {maxConcurrentTasks: 1, maxConcurrentPerEngine: 1}, [], h.state.sessions).unconfirmedSessionId, "s");
});

test("generic enqueue cannot inject another continuation branch", t => {
  const h = setup(t); h.seed();
  assert.throws(() => h.scheduler.enqueue({sessionId: "s", engine: "codex", text: "write again", resumedFrom: "original"}), error => error.statusCode === 400);
  assert.equal(Object.keys(h.state.tasks).length, 1);
});

test("changed native binding between resume acceptance and dispatch never calls adapter", async t => {
  const h = setup(t), parent = h.seed(); const child = h.scheduler.resume(parent.id, {});
  h.state.sessions.s.nativeIds.codex = "newer-unrelated-session"; h.relay.canRunTask = () => true; h.scheduler.kick();
  for (let i = 0; i < 20; i++) await Promise.resolve();
  assert.equal(h.state.tasks[child.id].status, "failed"); assert.equal(h.sent(), 0);
});


test("started legacy tasks with no end confirmation and active ancestor attempts fail closed", t => {
  const h = setup(t), parent = h.seed(); delete parent.executionEnded;
  assert.throws(() => h.scheduler.resume(parent.id, {}), conflict);
  parent.executionEnded = true; parent.status = "running";
  const child = h.seed("legacy-child", {resumedFrom: parent.id}); parent.resumedBy = child.id;
  assert.throws(() => h.scheduler.resume(child.id, {}), conflict);
  parent.status = "interrupted"; child.resumedFrom = child.id;
  assert.throws(() => h.scheduler.resume(child.id, {}), conflict);
  assert.equal(Object.keys(h.state.tasks).length, 2);
});


test("recovery of failed child creates its own next attempt, never rewrites parent chain", t => {
  const h = setup(t), p = h.seed(); const child = h.scheduler.resume(p.id, {});
  Object.assign(h.state.tasks[child.id], {status: "failed", executionEnded: true, startedAt: "2026-10-31T00:00:00.000Z"});
  const next = h.scheduler.resume(child.id, {});
  assert.notEqual(next.id, child.id); assert.equal(next.resumedFrom, child.id);
  assert.equal(p.resumedBy, child.id); assert.equal(h.state.tasks[child.id].resumedBy, next.id);
  assert.equal(h.scheduler.resume(p.id, {}).id, child.id);
  assert.equal(Object.keys(h.state.tasks).length, 3);
});


test("confirmed success clears stale recovery-wait diagnostics without faking unknown completion", t => {
  const h = setup(t), p = h.seed();
  applyMessageToTask(p, h.state.sessions.s, {id: "waiting", taskId: p.id, status: "streaming", errorInfo: {category: "transient", httpStatus: 503, retryable: true, executionEnded: null}});
  assert.equal(p.errorInfo.httpStatus, 503); assert.equal(p.executionEnded, null);
  applyMessageToTask(p, h.state.sessions.s, {id: "waiting", taskId: p.id, status: "completed", executionEnded: true});
  assert.equal(p.status, "completed"); assert.equal(p.errorInfo, undefined); assert.equal(h.scheduler.publicTask(p).errorInfo, null);
});

test("trusted long cooldown blocks early manual resume and virtual deadline permits one child", t => {
  const h = setup(t), p = h.seed();
  p.errorInfo = {category: "rate_limit", httpStatus: 429, retryable: true, retryAt: "2026-10-31T01:00:00.000Z", attempts: 1, executionEnded: true};
  assert.throws(() => h.scheduler.resume(p.id, {}), e => e.statusCode === 429 && e.errorInfo.retryAt === p.errorInfo.retryAt);
  assert.equal(Object.keys(h.state.tasks).length, 1);
  h.setNow(Date.UTC(2026, 9, 31, 1));
  const child = h.scheduler.resume(p.id, {}); assert.notEqual(child.id, p.id); assert.equal(h.scheduler.resume(p.id, {}).id, child.id);
  assert.equal(Object.keys(h.state.tasks).length, 2);
});

test("retry repairs a missing parent pointer only to its existing unique accepted child", t => {
  const h = setup(t), p = h.seed(); const child = h.scheduler.resume(p.id, {}); p.resumedBy = null;
  assert.equal(h.scheduler.resume(p.id, {}).id, child.id); assert.equal(p.resumedBy, child.id);
  assert.equal(Object.keys(h.state.tasks).length, 2);
});
