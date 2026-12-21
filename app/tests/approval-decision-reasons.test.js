"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createRelay } = require("../lib/relay");
const { createStore, fileOf, loadState, migrateState } = require("../lib/store");
const { tmpDir, waitUntil } = require("./helpers");

const NOW = "2026-10-14T02:00:00.000Z";
const REASON = "需要运行 npm test";

function isolatedDir(t) {
  const dataDir = tmpDir("approval-decision-reasons");
  t.after(() => {
    const absolute = path.resolve(dataDir);
    const relative = path.relative(path.resolve(os.tmpdir()), absolute);
    assert.ok(relative && !relative.startsWith("..") && !path.isAbsolute(relative));
    assert.match(path.basename(absolute), /^agent-relay-app-approval-decision-reasons-/);
    fs.rmSync(absolute, { recursive: true, force: true });
  });
  return dataDir;
}

function controlledCodex(options) {
  return {
    nativeId: "thread_approval_reason",
    supportsSessionApproval: true,
    async start() {},
    async initialize() {},
    async threadStart() { return { thread: { id: this.nativeId } }; },
    async runTurn() {
      this.turnId = "turn_approval_reason";
      options.onEvent({ type: "notification", method: "turn/started", params: {
        threadId: this.nativeId, turn: { id: this.turnId, status: "inProgress" },
      } });
      return new Promise((resolve) => { this.release = resolve; });
    },
    requestApproval() {
      return options.onApproval({ id: 10, method: "item/commandExecution/requestApproval", params: {
        threadId: this.nativeId, turnId: this.turnId,
        itemId: "command_approval_reason", command: "npm test", reason: REASON,
      } });
    },
    finish(status = "completed") {
      if (!this.release) return;
      const release = this.release;
      this.release = null;
      release({ status, text: "fake reply", turnId: this.turnId, completed: { id: this.turnId, status } });
    },
    async turnInterrupt() { this.finish("interrupted"); },
    async close() { this.finish("interrupted"); },
  };
}

async function heldApproval(t) {
  const dataDir = tmpDir("approval-decision-reasons");
  let adapter;
  const clock = { now: Date.parse(NOW) };
  const relay = createRelay({
    dataDir, now: () => clock.now,
    resolveEngines: () => [],
    harnessScanner: {
      scanHarnessesAsync: async () => [], peek: () => [],
      status: () => ({ scanning: false, scannedAt: NOW }),
      subscribe: () => () => {}, async close() {},
    },
    schedules: { timer: false },
    createCodex: (options) => { adapter = controlledCodex(options); return adapter; },
    createGrok: () => { throw new Error("Unexpected adapter in isolated approval test"); },
  });
  relay.store.state.settings.autoCollectArtifacts = false;
  t.after(async () => {
    if (adapter) adapter.finish("interrupted");
    await relay.close();
    await waitUntil(() => relay.jobs.size === 0, 2000);
    const absolute = path.resolve(dataDir);
    const relative = path.relative(path.resolve(os.tmpdir()), absolute);
    assert.ok(relative && !relative.startsWith("..") && !path.isAbsolute(relative));
    assert.match(path.basename(absolute), /^agent-relay-app-approval-decision-reasons-/);
    fs.rmSync(absolute, { recursive: true, force: true });
  });
  const session = relay.createSession({ engine: "codex", project: dataDir });
  const sending = relay.send(session.id, "fake approval task");
  await waitUntil(() => adapter && adapter.release, 2000);
  const promise = adapter.requestApproval();
  const card = session.messages.find((message) => message.role === "agent").approvals[0];
  assert.equal(card.reason, REASON);
  assert.equal(card.status, "pending");
  assert.equal(Object.hasOwn(card, "decisionReason"), false);
  return { relay, session, adapter, clock, sending, promise, card };
}

test("approval decisions preserve the agent explanation for every user choice", async (t) => {
  for (const [decision, status, native] of [
    ["allow_once", "accepted", "accept"],
    ["allow_session", "accepted", "acceptForSession"],
    ["reject", "declined", "decline"],
  ]) {
    await t.test(decision, async (sub) => {
      const f = await heldApproval(sub);
      f.clock.now += 1000;
      const response = f.relay.respondApproval(f.session.id, f.card.id, decision);
      assert.equal(await f.promise, native);
      assert.equal(response.status, status);
      assert.equal(response.decidedBy, "user");
      assert.equal(response.decisionReason, "user");
      assert.equal(response.reason, REASON);
      assert.equal(response.scope, decision === "allow_session" ? "session" : undefined);
      assert.throws(() => f.relay.respondApproval(f.session.id, f.card.id, decision), (error) => error.statusCode === 409);
      f.adapter.finish();
      await f.sending;
      assert.equal(f.card.reason, REASON);
      assert.equal(f.card.decisionReason, "user");
    });
  }
});

test("automatic approval decisions preserve explanations on stop, turn end and close", async (t) => {
  for (const [action, decisionReason] of [["stop", "stop"], ["turn end", "turn-ended"], ["close", "restart"]]) {
    await t.test(action, async (sub) => {
      const f = await heldApproval(sub);
      f.clock.now += 2000;
      if (action === "stop") await f.relay.stop(f.session.id);
      else if (action === "close") await f.relay.close();
      else f.adapter.finish();
      await f.sending;
      assert.equal(await f.promise, "decline");
      assert.equal(f.card.status, "declined");
      assert.equal(f.card.decidedBy, "system");
      assert.equal(f.card.decisionReason, decisionReason);
      assert.equal(f.card.reason, REASON);
      assert.equal(f.session.messages.find((message) => message.role === "agent").finishedAt,
        new Date(f.clock.now).toISOString());
      await f.relay.close();
      assert.equal(f.card.reason, REASON);
      assert.equal(f.card.decisionReason, decisionReason);
    });
  }
});

test("startup expires non-streaming pending approvals without changing their explanations", () => {
  const state = migrateState({ sessions: { s: { id: "s", rev: 6, busy: false, messages: [
    { id: "completed", role: "agent", status: "completed", approvals: [{ id: "pending", status: "pending", reason: REASON }] },
    { id: "interrupted", role: "agent", status: "interrupted", approvals: [{ id: "legacy-description", status: "pending", reason: "stop" }] },
  ] } } }, { now: () => NOW });
  const cards = state.sessions.s.messages.flatMap((message) => message.approvals);
  for (const card of cards) {
    assert.equal(card.status, "expired");
    assert.equal(card.decidedBy, "system");
    assert.equal(card.decisionReason, "restart");
  }
  assert.equal(cards[0].reason, REASON);
  assert.equal(cards[1].reason, "stop", "a legacy explanation must not become a legacy decision during this startup");
  assert.equal(state.sessions.s.rev, 7);
  assert.equal(migrateState(state, { now: () => NOW }).sessions.s.rev, 7);
});

test("startup migrates all four legacy decision codes across every message once per session", () => {
  const decisions = ["user", "stop", "turn-ended", "restart"];
  const state = migrateState({ prompts: {}, sessions: {
    legacy: { id: "legacy", rev: 11, messages: decisions.map((reason, index) => ({
      id: `message-${index}`, role: "agent", status: "completed", approvals: [{
        id: reason, status: reason === "user" ? "accepted" : "declined",
        decidedBy: reason === "user" ? "user" : "system", reason,
        ...(reason === "user" ? { scope: "session" } : {}),
      }],
    })) },
    untouched: { id: "untouched", rev: 4, messages: [{ role: "agent", status: "completed", approvals: [
      { id: "explanation", status: "accepted", decidedBy: "user", reason: REASON },
    ] }] },
  } }, { now: () => NOW });
  const migrated = state.sessions.legacy;
  for (let index = 0; index < decisions.length; index++) {
    const card = migrated.messages[index].approvals[0];
    assert.equal(card.decisionReason, decisions[index]);
    assert.equal(card.reason, "");
    assert.equal(card.decidedBy, index === 0 ? "user" : "system");
    assert.equal(card.status, index === 0 ? "accepted" : "declined");
  }
  assert.equal(migrated.messages[0].approvals[0].scope, "session");
  assert.equal(migrated.rev, 12);
  assert.equal(state.sessions.untouched.rev, 4);
  assert.equal(Object.hasOwn(state.sessions.untouched.messages[0].approvals[0], "decisionReason"), false);
  const snapshot = JSON.stringify(state);
  assert.equal(JSON.stringify(migrateState(state, { now: () => NOW })), snapshot);
  assert.equal(JSON.stringify(migrateState(state, { now: () => NOW })), snapshot);
});

test("startup does not reinterpret old descriptions without decidedBy", async (t) => {
  for (const decidedBy of [undefined, null, "", false, 0]) {
    await t.test(`decidedBy=${String(decidedBy)}`, () => {
      const card = { id: "old", status: "declined", reason: "stop" };
      if (decidedBy !== undefined) card.decidedBy = decidedBy;
      const original = { ...card };
      const state = migrateState({ sessions: { s: { id: "s", rev: 8, messages: [{
        role: "agent", status: "completed", approvals: [card],
      }] } } }, { now: () => NOW });
      assert.deepEqual(state.sessions.s.messages[0].approvals[0], original);
      assert.equal(state.sessions.s.rev, 8);
    });
  }
});

test("startup preserves every existing decisionReason field including empty and null", async (t) => {
  for (const decisionReason of ["stop", "", null, undefined]) {
    await t.test(`decisionReason=${String(decisionReason)}`, () => {
      const card = { id: "current", status: "declined", reason: "user", decidedBy: "user", decisionReason };
      const original = { ...card };
      const state = migrateState({ sessions: { s: { id: "s", rev: 8, messages: [{
        role: "agent", status: "completed", approvals: [card],
      }] } } }, { now: () => NOW });
      assert.deepEqual(state.sessions.s.messages[0].approvals[0], original);
      assert.equal(Object.hasOwn(state.sessions.s.messages[0].approvals[0], "decisionReason"), true);
      assert.equal(state.sessions.s.rev, 8);
    });
  }
});

test("startup only migrates exact legacy codes", () => {
  const cards = ["Stop", " stop", "turn-ended ", "restart\n", "user explanation", "", null].map((reason, index) => ({
    id: `not-code-${index}`, status: "accepted", decidedBy: "user", reason,
  }));
  const expected = cards.map((card) => ({ ...card }));
  const state = migrateState({ sessions: { s: { id: "s", rev: 1, messages: [{
    role: "agent", status: "completed", approvals: cards,
  }] } } }, { now: () => NOW });
  assert.deepEqual(state.sessions.s.messages[0].approvals, expected);
  assert.equal(state.sessions.s.rev, 1);
});

test("startup migrates historical cards on streaming messages while keeping live pending explanations", () => {
  const state = migrateState({ sessions: { s: { id: "s", busy: false, rev: 2, messages: [
    { role: "agent", status: "streaming", approvals: [
      { id: "historical", status: "declined", decidedBy: "system", reason: "turn-ended" },
      { id: "live", status: "pending", reason: REASON },
    ] },
    { role: "agent", status: "stopping", approvals: [{ id: "stopping", status: "pending", reason: "stop" }] },
  ] } } }, { now: () => NOW });
  const session = state.sessions.s;
  assert.equal(session.rev, 3);
  assert.equal(session.messages[0].approvals[0].decisionReason, "turn-ended");
  assert.equal(session.messages[0].approvals[0].reason, "");
  for (const card of [session.messages[0].approvals[1], session.messages[1].approvals[0]]) {
    assert.equal(card.status, "pending");
    assert.equal(Object.hasOwn(card, "decisionReason"), false);
    assert.equal(Object.hasOwn(card, "decidedBy"), false);
  }
  assert.equal(session.messages[0].approvals[1].reason, REASON);
  assert.equal(session.messages[1].approvals[0].reason, "stop");
  assert.equal(migrateState(state, { now: () => NOW }).sessions.s.rev, 3);
});

test("busy restart and multiple approval migrations share one session revision increment", () => {
  const state = migrateState({ sessions: { s: { id: "s", rev: 20, busy: true,
    stopState: "stopping", stopError: "previous stop", messages: [
      { role: "agent", status: "completed", approvals: [
        { id: "old-user", status: "accepted", decidedBy: "user", reason: "user" },
        { id: "old-stop", status: "declined", decidedBy: "system", reason: "stop" },
      ] },
      { role: "agent", status: "streaming", approvals: [{ id: "pending", status: "pending", reason: REASON }] },
    ],
  } } }, { now: () => NOW });
  const session = state.sessions.s;
  assert.equal(session.rev, 21);
  assert.equal(session.busy, false);
  assert.equal(session.stopState, null);
  assert.equal(session.stopError, null);
  assert.equal(session.messages[1].executionEnded, true);
  assert.equal(session.messages[0].approvals[0].decisionReason, "user");
  assert.equal(session.messages[0].approvals[1].decisionReason, "stop");
  assert.equal(session.messages[1].status, "interrupted");
  assert.equal(session.messages[1].approvals[0].decisionReason, "restart");
  assert.equal(session.messages[1].approvals[0].reason, REASON);
  assert.equal(migrateState(state, { now: () => NOW }).sessions.s.rev, 21);
});

test("disk startup migration is repeatable before save and idempotent after saving", (t) => {
  const dataDir = isolatedDir(t);
  const raw = JSON.stringify({ prompts: {}, sessions: { s: { id: "s", rev: 30, messages: [{
    role: "agent", status: "completed", approvals: [
      { id: "old", status: "accepted", decidedBy: "user", reason: "user" },
      { id: "pending", status: "pending", reason: REASON },
      { id: "old-description", status: "declined", reason: "stop" },
      { id: "empty-code", status: "declined", decidedBy: "user", reason: "user", decisionReason: "" },
      { id: "null-code", status: "declined", decidedBy: "system", reason: "stop", decisionReason: null },
    ],
  }] } } });
  fs.writeFileSync(fileOf(dataDir), raw, "utf8");
  const first = loadState(dataDir, { now: () => NOW });
  const repeated = loadState(dataDir, { now: () => NOW });
  assert.deepEqual(repeated, first);
  assert.equal(fs.readFileSync(fileOf(dataDir), "utf8"), raw, "loading alone leaves source state unchanged");
  assert.equal(first.sessions.s.rev, 31);
  const store = createStore(dataDir, { now: () => NOW });
  store.save();
  store.close();
  const saved = fs.readFileSync(fileOf(dataDir), "utf8");
  for (let index = 0; index < 2; index++) {
    const restarted = createStore(dataDir, { now: () => NOW });
    try {
      assert.deepEqual(restarted.state, first);
      assert.equal(restarted.state.sessions.s.rev, 31);
      restarted.save();
      assert.equal(fs.readFileSync(fileOf(dataDir), "utf8"), saved);
    } finally {
      restarted.close();
    }
  }
  const cards = first.sessions.s.messages[0].approvals;
  assert.deepEqual(cards.map((card) => [card.reason, card.decisionReason]), [
    ["", "user"], [REASON, "restart"], ["stop", undefined], ["user", ""], ["stop", null],
  ]);
});
