"use strict";

// Synthetic-only tests for:
// 1. Parallel per-member group chat lanes mirrored live into the single normal chat timeline (NO fanout cards, NO waiting!)
// 2. Member brief & group rules deduplication per native session (only sent once, refreshed on edit or /compact)
// 3. Cross-member shared history & live same-directory supervising ("监工") awareness
// 4. Free @member auto-delegation & loop cap, stop cancellation across all parallel lanes, and ACP+Codex parallel image forwarding.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const cp = require("node:child_process");

for (const name of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]) {
  cp[name] = () => { throw new Error("GROUP_CHAT_TEST_PROCESS_FORBIDDEN"); };
}
globalThis.fetch = () => { throw new Error("GROUP_CHAT_TEST_NETWORK_FORBIDDEN"); };

const { createRelay } = require("../lib/relay");
const { createMemoryVault } = require("../lib/model-sources");
const { parseMemberMentions, explicitMemberHandoffs, stripCodeForMentions, formatGroupHistoryForLane, advanceGroupLaneHistory, buildGroupChatPrompt } = require("../lib/group-chat");
const { waitUntil } = require("./helpers");

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test("shared history identifies the recipient of an accepted in-turn follow-up", () => {
  const parent = { messages: [
    { id: "prior", role: "user", text: "检查进度" },
    { id: "followup", role: "user", text: "继续", steer: true, memberId: "a", memberSnapshot: { name: "甲" } },
  ] };
  advanceGroupLaneHistory(parent, "a", ["followup"]);
  const fromA = formatGroupHistoryForLane(parent, "a", parent.groupLaneDelivered.a, {});
  const fromB = formatGroupHistoryForLane(parent, "b", undefined, {});
  assert.equal(fromA.text, "[用户]\n检查进度");
  assert.equal(fromB.text, "[用户]\n检查进度\n\n[用户 → 甲]\n继续");
});

function createFixture(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mh-group-chat-test-"));
  const home = path.join(root, "empty-home");
  const project = path.join(root, "project");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(project, { recursive: true });
  const scanner = {
    peek: () => [],
    scanHarnessesAsync: async () => [],
    subscribe: () => () => {},
    status: () => ({ scanning: false }),
    readLocalAuthAsync: async () => { throw new Error("AUTH_FORBIDDEN"); },
    async close() {},
  };
  const vault = createMemoryVault();
  vault.get = async () => { throw new Error("CREDENTIAL_FORBIDDEN"); };

  const calls = [];
  let turnSeq = 0;
  let threadSeq = 0;
  let acpSeq = 0;

  if (options.savedState) {
    const dir = path.join(root, "data");
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify(options.savedState));
  }
  const relay = createRelay({
    dataDir: path.join(root, "data"),
    resolveEngines: () => [],
    harnessScanner: scanner,
    artifactTimer: false,
    schedules: { timer: false },
    projectMenu: { timer: false },
    libraryHome: home,
    skillRoots: options.sharedSkills ? [{ source: "custom-shared", label: "Shared", dir: path.join(project, "skills") }] : [],
    mcpSources: [],
    integrationEnv: {},
    modelSourceVault: vault,
    nativeHistory: { home, roots: { codex: [], grok: [], claude: [], kimi: [], kimi2: [], pi: [], dsh: [] } },
    git: { run: async () => ({ ok: false }) },
    createCodex: () => ({
      ...(options.onSteer ? { canSteer: true, turnSteer: options.onSteer } : {}),
      async start() {},
      async initialize() {},
      async threadStart() { return { thread: { id: `thr-synthetic-codex-${++threadSeq}` } }; },
      async threadResume(req) { return { thread: { id: (req && req.threadId) || `thr-synthetic-codex-${++threadSeq}` } }; },
      async mcpServerStatusList() { return { data: [{ name: "design", tools: { read: { name: "read" } } }] }; },
      async skillsList() { return { data: [{ cwd: project, skills: [{ name: "guide", path: path.join(home, "guide", "SKILL.md"), enabled: true }] }] }; },
      async runTurn(req) {
        const idx = ++turnSeq;
        const rec = { engine: "codex", idx, text: req.text, input: req.input };
        calls.push(rec);
        const handler = options.onTurn;
        if (handler) return handler(rec, req);
        return { status: "completed", completed: { status: "completed" }, text: `codex-reply-${idx}`, turnId: `turn-c-${idx}` };
      },
      async turnInterrupt() { return { ok: true }; },
      async close() { return { exited: true, processExitConfirmed: true, cleanupVerified: true }; },
    }),
    createGrok: (conn) => {
      const engName = conn.engineId || conn.engine || conn.id || "acp";
      return {
        ...(engName === "antigravity" && options.transport ? { antigravityTransport: options.transport } : {}),
        ...(options.swarm ? { listCommands: () => [{ name: "swarm" }] } : {}),
        initializeResult: { agentCapabilities: { promptCapabilities: { image: true }, loadSession: true } },
        async start() {},
        async initialize() {},
        async sessionNew() { return { sessionId: `acp-synthetic-${engName}-${++acpSeq}` }; },
        async sessionLoad(req) { return { sessionId: (req && req.sessionId) || `acp-synthetic-${engName}-${++acpSeq}` }; },
        async sessionPrompt(req) {
          const idx = ++turnSeq;
          const promptText = Array.isArray(req.prompt)
            ? req.prompt.filter((b) => b && b.type === "text").map((b) => b.text).join("\n")
            : String(req.text || "");
          const hasImage = Array.isArray(req.prompt) && req.prompt.some((b) => b && b.type === "image");
          const rec = { engine: engName, idx, text: promptText, hasImage };
          calls.push(rec);
          const handler = options.onTurn;
          if (handler) {
            const r = await handler(rec, req);
            return { stopReason: r.status === "failed" ? "error" : (r.status === "interrupted" ? "cancelled" : "end_turn"), text: r.text || "", ...(r.error ? { error: r.error } : {}) };
          }
          return { stopReason: "end_turn", text: `acp-reply-${idx}` };
        },
        async sessionCancel() { return { ok: true }; },
        async close() { return { exited: true, processExitConfirmed: true, cleanupVerified: true }; },
      };
    },
  });
  relay.patchSettings({ autoCollectArtifacts: false, executionMode: "project", maxConcurrentTasks: 4, maxConcurrentPerEngine: 4 });
  relay.store.state.connections.claude = { id: "claude", name: "Claude Code", protocol: "acp", enabled: true, command: "never-run" };
  relay.store.state.connections.antigravity = { id: "antigravity", name: "Antigravity", protocol: "acp", enabled: true, command: "never-run" };
  relay.registry.imageCapabilities = async () => ({ image: true, executionModes: ["full", "project"] });

  t.after(async () => {
    relay.jobs.clear();
    await relay.close();
    const real = fs.realpathSync(root);
    assert.equal(path.dirname(real), fs.realpathSync(os.tmpdir()));
    assert.match(path.basename(real), /^mh-group-chat-test-/);
    fs.rmSync(real, { recursive: true, force: true });
  });

  return { relay, project, calls };
}

test("busy group steer delivers parent attachments to the selected Codex turn and publishes one durable public message", { timeout: 12000 }, async t => {
  const release = deferred(), acknowledge = deferred(), deliveries = [];
  const { relay, project, calls } = createFixture(t, {
    onTurn: () => release.promise,
    onSteer: async input => {
      deliveries.push(input);
      await acknowledge.promise;
      return { turnId: input.expectedTurnId };
    },
  });
  const space = relay.createSpace({ name: "Synthetic chat", folders: [project], mode: "mention",
    members: [{ name: "A", engine: "codex", executionMode: "project" }, { name: "B", engine: "codex", executionMode: "project" }] }).space;
  const parent = relay.createSession({ project, spaceId: space.id, engine: "codex" });
  const first = relay.enqueueTask({ sessionId: parent.id, memberId: space.members[0].id, text: "Start A" });
  const other = relay.enqueueTask({ sessionId: parent.id, memberId: space.members[1].id, text: "Start B" });
  const save = relay.saveNow;
  try {
    await waitUntil(() => calls.length === 2, 4000).catch(err => { throw new Error([err.message, relay.getTask(first.id).status, relay.getTask(first.id).error, relay.getTask(other.id).status, relay.getTask(other.id).error].join(" ")); });
    const lane = relay.getSession(first.laneSessionId), job = relay.getJob(lane.id);
    relay._onAdapterEvent(lane.id, { type: "notification", method: "turn/started", params: {
      threadId: job.nativeId, turn: { id: "active-group-turn" },
    } }, job.adapter, "codex");
    const image = relay.addAttachment(parent.id, { name: "synthetic.png", mime: "image/png",
      data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==" });
    const body = { memberId: space.members[0].id, laneSessionId: lane.id, text: "Keep going",
      attachments: [image.id], expectedTurnId: job.turnId, expectedTaskId: first.id, clientRequestId: "synthetic-group-steer" };
    await assert.rejects(relay.steer(parent.id, { ...body, memberId: space.members[1].id }), e => e.deliveryState === "rejected" && !e.fallback);
    await assert.rejects(relay.steer(parent.id, { ...body, expectedTaskId: other.id }), e => e.deliveryState === "rejected");
    const foreign = relay.createSession({ project, engine: "codex" });
    await assert.rejects(relay.steer(foreign.id, body), e => e.deliveryState === "rejected" && !e.fallback);
    const frames = [];
    t.after(relay.subscribe(parent.id, { write(frame) { frames.push(frame); } }, { patch: true, knownRev: parent.rev }));
    const pending = relay.steer(parent.id, body);
    await waitUntil(() => deliveries.length === 1);
    assert.equal(parent.messages.filter(m => m.steer).length, 0);
    assert.equal(deliveries[0].threadId, job.nativeId);
    assert.ok(deliveries[0].input.some(i => i.type === "localImage"));
    // An acknowledgement may arrive after the two native turns settle.
    release.resolve({ status: "completed", text: "done" });
    await waitUntil(() => !relay.getJob(lane.id));
    relay.saveNow = () => { throw Object.assign(new Error("synthetic store failed"), { code: "STORE_DURABILITY_FAILED" }); };
    acknowledge.resolve();
    await assert.rejects(pending, e => e.nativeAccepted === true && e.steerMessage.memberId === body.memberId);
    relay.saveNow = save;
    const retry = await relay.steer(parent.id, body);
    assert.equal(deliveries.length, 1);
    assert.equal(retry.message.id, retry.delivery.messageId);
    assert.equal(retry.message.memberSnapshot.name, "A");
    assert.equal(retry.message.laneSessionId, lane.id);
    assert.equal(retry.message.steerReplyId, job.agentMsgId);
    assert.equal(retry.message.steerReplyChars, 0);
    assert.deepEqual(retry.message.steerReplyBoundary, lane.messages.find(m => m.steer).steerReplyBoundary);
    assert.equal(retry.message.steerReplyBoundary.itemCount, 0);
    assert.equal(retry.message.attachments[0].id, image.id);
    assert.equal(parent.messages.filter(m => m.steer).length, 1);
    assert.equal(lane.messages.filter(m => m.steer).length, 1);
    assert.equal(relay.getSession(other.laneSessionId).messages.filter(m => m.steer).length, 0);
    assert.ok(frames.some(frame => frame.includes("synthetic-group-steer") && frame.includes("Keep going")));
    const history = formatGroupHistoryForLane(parent, body.memberId, parent.groupLaneDelivered[body.memberId], {});
    assert.ok(!history.deliveredIds.includes(retry.message.id));
  } finally {
    relay.saveNow = save;
    acknowledge.resolve();
    release.resolve({ status: "completed", text: "done" });
  }
});

test("an input during the final answer goes to the next group turn once, on the original member", async t => {
  const end = deferred(), steers = [];
  const { relay, project, calls } = createFixture(t, {
    onTurn: rec => rec.idx === 1 ? end.promise : { status: "completed", text: "Second answer", turnId: "second" },
    onSteer: async input => { steers.push(input); return { turnId: input.expectedTurnId }; },
  });
  const space = relay.createSpace({ name: "Synthetic", mode: "free", folders: [project],
    members: [{ name: "A", engine: "codex", executionMode: "project" }, { name: "B", engine: "claude", executionMode: "project" }] }).space;
  const parent = relay.createSession({ project, spaceId: space.id, engine: "codex" });
  const send = text => relay.enqueueTask({ sessionId: parent.id, memberId: space.members[0].id, text, allowAutoMention: false });
  try {
    const first = send("Start");
    await waitUntil(() => calls.length === 1, 4000);
    const job = relay.getJob(first.laneSessionId);
    const notify = (method, params) => relay._onAdapterEvent(job.sessionId, { type: "notification", method,
      params: { threadId: job.nativeId, ...params } }, job.adapter, "codex");
    notify("turn/started", { turn: { id: "first" } });
    notify("item/started", { turnId: "first", item: { id: "final", type: "agentMessage", phase: "final_answer" } });
    const text = "Also check the other files";
    await assert.rejects(relay.steer(parent.id, { text, memberId: space.members[0].id, laneSessionId: first.laneSessionId,
      expectedTaskId: first.id, expectedTurnId: "first", clientRequestId: "during-final" }),
      e => e.fallback === "queue" && e.deliveryState === "rejected");
    const second = send(text);
    assert.equal(second.laneSessionId, first.laneSessionId);
    assert.equal(calls.length, 1);
    end.resolve({ status: "completed", turnId: "first", text: "First answer" });
    await waitUntil(() => relay.getTask(second.id).status === "completed", 4000);
    assert.equal(steers.length, 0);
    assert.equal(calls.length, 2);
    assert.ok(calls[1].text.includes(text));
    assert.equal(parent.messages.filter(m => m.role === "user" && m.text === text).length, 1);
  } finally { end.resolve({ status: "completed", turnId: "first" }); }
});

test("steering a queued single-recipient group task reuses its parent user bubble", async t => {
  const release = deferred(), deliveries = [];
  const { relay, project, calls } = createFixture(t, { onTurn: () => release.promise, onSteer: async input => {
    deliveries.push(input); return { turnId: input.expectedTurnId };
  } });
  const space = relay.createSpace({ name: "Synthetic queue", mode: "free", folders: [project],
    members: [{ name: "A", engine: "codex", executionMode: "project" }, { name: "B", engine: "claude", executionMode: "project" }] }).space;
  const parent = relay.createSession({ project, spaceId: space.id, engine: "codex" });
  const send = text => relay.enqueueTask({ sessionId: parent.id, memberId: space.members[0].id, text });
  try {
    const first = send("Start");
    await waitUntil(() => calls.length === 1, 4000).catch(err => { throw new Error([err.message, relay.getTask(first.id).status, relay.getTask(first.id).error].join(" ")); });
    const q = send("One public follow-up");
    const original = parent.messages.find(m => m.taskId === q.id && m.role === "user");
    const job = relay.getJob(first.laneSessionId);
    relay._onAdapterEvent(first.laneSessionId, { type: "notification", method: "turn/started", params: {
      threadId: job.nativeId, turn: { id: "queued-group-turn" },
    } }, job.adapter, "codex");
    const body = { expectedTurnId: job.turnId, clientRequestId: "queued-to-group" };
    await relay.steerQueuedTask(q.id, body);
    await relay.steerQueuedTask(q.id, body);
    assert.deepEqual(parent.messages.filter(m => m.role === "user").map(m => m.text), ["Start", "One public follow-up"]);
    assert.equal(original.steerRequestId, body.clientRequestId);
    assert.equal(original.steerQueuedTaskId, q.id);
    assert.equal(deliveries.length, 1);
  } finally { release.resolve({ status: "completed", text: "done" }); }
});

test("a queued broadcast preserves both member acknowledgements on one shared user message", async t => {
  const release = deferred(), deliveries = [];
  const { relay, project, calls } = createFixture(t, { onTurn: () => release.promise, onSteer: async input => {
    deliveries.push(input);
    if (input.input[0].text === "Unknown delivery") throw new Error("synthetic connection lost");
    return { turnId: input.expectedTurnId };
  } });
  const space = relay.createSpace({ name: "Synthetic broadcast", mode: "free", folders: [project],
    members: [{ name: "A", engine: "codex", executionMode: "project" }, { name: "B", engine: "codex", executionMode: "project" }] }).space;
  const parent = relay.createSession({ project, spaceId: space.id, engine: "codex" });
  const send = text => relay.enqueueTask({ sessionId: parent.id, groupBroadcast: true, text });
  try {
    send("Start both");
    await waitUntil(() => calls.length === 2, 6000);
    const q = send("Shared input");
    const original = parent.messages.find(m => m.groupFirstTaskId === q.id);
    for (const taskId of q.groupTaskIds) {
      const task = relay.getTask(taskId), job = relay.getJob(task.sessionId);
      const expectedTurnId = "turn-" + task.memberId;
      relay._onAdapterEvent(task.sessionId, { type: "notification", method: "turn/started", params: {
        threadId: job.nativeId, turn: { id: expectedTurnId },
      } }, job.adapter, "codex");
      const body = { expectedTurnId, clientRequestId: "broadcast-" + taskId };
      await relay.steerQueuedTask(taskId, body);
      await relay.steerQueuedTask(taskId, body);
    }
    assert.equal(original.memberId, undefined);
    assert.equal(original.steerRequestId, undefined);
    assert.deepEqual(Object.keys(original.groupSteerDeliveries).sort(), space.members.map(m => m.id).sort());
    const diskParent = JSON.parse(fs.readFileSync(path.join(project, "..", "data", "state.json"), "utf8")).sessions[parent.id];
    const delivered = diskParent.messages.find(m => m.id === original.id).groupSteerDeliveries;
    for (const member of space.members) assert.equal(delivered[member.id].steerReplyBoundary.itemCount, 0);
    assert.equal(parent.messages.filter(m => m.role === "user").length, 2);
    assert.equal(deliveries.length, 2);
    const memberId = space.members[0].id;
    const body = { laneSessionId: parent.groupLanes[memberId], memberId, expectedTurnId: "turn-" + memberId,
      text: "Unknown delivery", clientRequestId: "uncertain-group-steer" };
    await assert.rejects(relay.steer(parent.id, body), e => e.deliveryState === "unknown");
    await assert.rejects(relay.steer(parent.id, body), e => e.deliveryState === "unknown");
    assert.equal(deliveries.length, 3);
    assert.equal(parent.messages.some(m => m.text === body.text), false);
    const resolved = relay.resolveSteerDelivery(parent.id, { requestId: body.clientRequestId, confirmedByUser: true, resolution: "not-delivered" });
    assert.equal(resolved.delivery.state, "rejected");
  } finally { release.resolve({ status: "completed", text: "done" }); }
});

test("startup restores only accepted old lane inputs in chronological order without resending", t => {
  const { relay, project } = createFixture(t);
  const parent = relay.createSession({ project, engine: "codex" });
  const lane = relay.createSession({ project, engine: "codex", parentSessionId: parent.id });
  const foreign = relay.createSession({ project, engine: "codex", parentSessionId: parent.id });
  parent.groupLanes = { a: lane.id };
  lane.groupLane = { parentSessionId: parent.id, memberId: "a" };
  foreign.groupLane = { parentSessionId: parent.id, memberId: "a" };
  const when = tick => "2026-01-01T00:00:0" + tick + "Z";
  parent.messages.push({ id: "first", role: "user", text: "First", createdAt: when(1) },
    { id: "queued", role: "user", text: "Queued", groupRoundId: "round", createdAt: when(3) },
    { id: "last", role: "user", text: "Last", createdAt: when(7) });
  lane.steerDeliveries = {};
  for (const [n, state, queueId] of [[2, "accepted"], [4, "unknown"], [5, "accepted", "tq"], [6, "accepted", "missing-task"]]) {
    const requestId = "r" + n, id = "m" + n;
    lane.messages.push({ id, role: "user", steer: true, steerRequestId: requestId, steerQueuedTaskId: queueId || null,
      text: "input " + n, expectedTurnId: "turn", createdAt: when(n) });
    lane.steerDeliveries[requestId] = { state, requestId, expectedTurnId: "turn", queuedTaskId: queueId, messageId: id };
  }
  relay.store.state.tasks.tq = { id: "tq", sessionId: lane.id, status: "cancelled", input: {},
    groupTurn: { kind: "initial", roundId: "round", triggerUserMessageId: "queued" } };
  foreign.messages.push({ ...lane.messages[0], id: "foreign" });
  foreign.steerDeliveries = { r2: { ...lane.steerDeliveries.r2, messageId: "foreign" } };
  const restart = state => createFixture(t, { savedState: structuredClone(state) });
  const migrated = restart(relay.store.state), next = restart(migrated.relay.store.state);
  for (const f of [migrated, next]) {
    const restored = f.relay.getSession(parent.id);
    assert.deepEqual(restored.messages.map(m => m.id), ["first", "m2", "queued", "last"]);
    assert.equal(restored.messages[2].steerRequestId, "r5");
    assert.equal(f.calls.length, 0);
  }
});

test("long group history stays within the recent window and does not rotate expired legacy receipts", () => {
  const rows = Array.from({ length: 900 }, (_, i) => ({ id: "m" + i, role: "user", text: "synthetic " + i + " " + "a".repeat(120) }));
  const parent = { messages: rows, groupLaneDelivered: { worker: rows.slice(-600).map(row => row.id) } };
  const read = () => formatGroupHistoryForLane(parent, "worker", parent.groupLaneDelivered.worker, {});
  const history = read();
  assert.ok(history.text.length <= 24000 && history.text.includes("synthetic 299 "));
  assert.ok(history.omittedIds.length > 0);
  assert.equal(history.deliveredIds.length + history.omittedIds.length, 300);
  assert.ok(!history.text.includes("synthetic 899 "));
  // A failed or waiting send has no receipt; its retry gets the same window.
  assert.equal(read().text, history.text);
  advanceGroupLaneHistory(parent, "worker", history.deliveredIds.concat(history.omittedIds));
  assert.deepEqual(parent.groupLaneDelivered.worker, { throughId: "m899", pendingIds: [] });
  for (let i = 0; i < 3; i++) assert.equal(read().text, "");
  rows.push({ id: "new", role: "user", text: "one new prompt" });
  assert.deepEqual(read().deliveredIds, ["new"]);
});

test("late teammate output survives out-of-order acknowledgements and legacy cursor recovery", () => {
  const parent = { messages: [{ id: "old", role: "user", text: "old" }], groupLaneCursors: { worker: "old" } };
  const read = () => formatGroupHistoryForLane(parent, "worker", parent.groupLaneDelivered?.worker ?? parent.groupLaneCursors.worker, {});
  parent.messages.push({ id: "slow", role: "agent", memberId: "other", status: "streaming", text: "unconfirmed" },
    { id: "a", role: "user", text: "A" });
  const queued = read();
  assert.deepEqual(queued.deliveredIds, ["a"]);
  parent.messages.push({ id: "b", role: "user", text: "B" });
  advanceGroupLaneHistory(parent, "worker", read().deliveredIds);
  advanceGroupLaneHistory(parent, "worker", queued.deliveredIds);
  assert.deepEqual(parent.groupLaneDelivered.worker, { throughId: "b", pendingIds: ["slow"] });
  assert.equal(read().text, "");
  Object.assign(parent.messages[1], { status: "completed", text: "later final answer" });
  assert.match(read().text, /later final answer/);
  assert.deepEqual(read().deliveredIds, ["slow"]);
  advanceGroupLaneHistory(parent, "worker", ["slow"]);
  assert.equal(read().text, "");
  // A revert or old store may have dropped the checkpoint message.
  parent.messages.pop();
  assert.ok(read().text.includes("later final answer"));
});

test("a completed group send commits the recent-history checkpoint before the next dispatch", async t => {
  const f = createFixture(t);
  const space = f.relay.createSpace({ name: "long group", folders: [f.project], mode: "free",
    members: ["First", "Second"].map(name => ({ name, engine: "codex", executionMode: "project" })) }).space;
  const parent = f.relay.createSession({ spaceId: space.id, project: f.project, engine: "codex", executionMode: "project" });
  for (let i = 0; i < 700; i++) parent.messages.push({ id: "old-" + i, role: "user", text: "synthetic-old-" + i });
  f.relay.enqueueTask({ sessionId: parent.id, text: "round one", groupBroadcast: true });
  await waitUntil(() => f.calls.length === 2 && !parent.busy, 4000);
  for (const member of space.members) assert.ok(parent.groupLaneDelivered[member.id].throughId);
  f.relay.enqueueTask({ sessionId: parent.id, text: "round two", groupBroadcast: true });
  await waitUntil(() => f.calls.length === 4 && !parent.busy, 4000);
  for (const call of f.calls.slice(0, 2)) assert.match(call.text, /synthetic-old-699/);
  for (const call of f.calls.slice(2)) assert.doesNotMatch(call.text, /synthetic-old-/);
});

test("parseMemberMentions supports CJK/ASCII names, longest match, ignores code blocks and emails, excludes self", () => {
  const members = [
    { id: "m1", name: "Codex" },
    { id: "m2", name: "Codex Pro" },
    { id: "m3", name: "前端小艺" },
    { id: "m4", name: "测试" },
  ];
  const text = [
    "请联系 foo@Codex.com 核对邮件，",
    "代码里的 ```js\n// @Codex Pro @测试\n``` 和 `@前端小艺` 不算。",
    "这里真正需要 @前端小艺 配合 @Codex Pro 完成收尾，再让 @前端小艺 复查。",
  ].join("\n");
  assert.equal(stripCodeForMentions("`@前端小艺` ok").includes("前端小艺"), false);
  const found = parseMemberMentions(text, members, "m1");
  assert.deepEqual(found.map((m) => m.id), ["m3", "m2"]);
  assert.deepEqual(parseMemberMentions("@Codex 自己叫自己", members, "m1"), []);
});

test("addressed handoffs require a real instruction outside quoted examples and code", () => {
  const members = [{ id: "a", name: "A" }, { id: "b", name: "Antigravity" }];
  const parse = s => explicitMemberHandoffs(s, members, "a").map(h => [h.member.id, h.instruction]);
  assert.deepEqual(parse("**@Antigravity**，请接前端，改 `view.js`"), [["b", "@Antigravity，请接前端，改 `view.js`"]]);
  assert.deepEqual(parse("＠Antigravity（前端）请接手"), [["b", "＠Antigravity（前端）请接手"]]);
  for (const example of ["@Antigravity 已经做好了", "@Antigravity 请假了", "@Antigravity 请不要启动", "@A 请复核",
    "模板：\n@Antigravity 请接前端",
    "刚才提到 @Antigravity 请负责", "> @Antigravity 请接手", "    @Antigravity 请接手",
    "`@Antigravity 请接手`", "```md\n@Antigravity 请接手", "~~~~\n@Antigravity 请接手\n~~~\n@Antigravity 请接手"]) {
    assert.deepEqual(parse(example), [], example);
  }
});

test("a completed public Codex handoff from an older named round queues once on a busy recipient", { timeout: 12000 }, async t => {
  const aGate = deferred(), bGate = deferred();
  const instruction = "@Antigravity 请接前端，修正侧栏布局";
  const f = createFixture(t, { onTurn: async rec => {
    if (rec.idx === 1) await aGate.promise;
    if (rec.idx === 2) await bGate.promise;
    return { status: "completed", completed: { status: "completed" }, text: rec.idx === 1 ? instruction : "完成", turnId: "turn-" + rec.idx };
  } });
  const members = [{ name: "A", engine: "codex" }, { name: "Antigravity", engine: "antigravity" }];
  const sp = f.relay.createSpace({ name: "handoff", mode: "mention", folders: [f.project], members }).space;
  const parent = f.relay.createSession({ spaceId: sp.id, project: f.project, engine: "codex" });
  const send = (id, text) => f.relay.enqueueTask({ sessionId: parent.id, memberId: id, text, allowAutoMention: false });
  try {
    const a = send(sp.members[0].id, "请看后端");
    await waitUntil(() => f.calls.length === 1, 4000);
    const b = send(sp.members[1].id, "另一个任务");
    await waitUntil(() => f.calls.length === 2, 4000);
    const job = f.relay.getJob(a.laneSessionId);
    const base = { threadId: job.nativeId, turnId: "turn-1" };
    const wire = (method, params) => f.relay._onAdapterEvent(a.laneSessionId, { type: "notification", method, params }, job.adapter, job.engine);
    wire("turn/started", { threadId: job.nativeId, turn: { id: "turn-1" } });
    const item = { id: "update", type: "agentMessage", phase: "commentary", text: "[参考](reports/design.md)\n" + instruction };
    wire("item/agentMessage/delta", { ...base, itemId: item.id, delta: instruction });
    wire("item/completed", { ...base, item: { ...item, type: "reasoning" } });
    wire("item/completed", { ...base, turnId: "other-turn", item });
    const receipts = () => parent.messages.filter(m => m.kind === "group_turn" && m.groupTurn?.kind === "handoff" && m.taskId);
    assert.equal(receipts().length, 0);
    wire("item/completed", { ...base, item });
    wire("item/completed", { ...base, item });
    assert.equal(receipts().length, 1);
    const follow = f.relay.getTask(receipts()[0].taskId);
    assert.equal(follow.sessionId, b.laneSessionId);
    assert.equal(follow.status, "queued");
    assert.equal(f.relay.getTask(a.id).status, "running");
    aGate.resolve();
    await waitUntil(() => f.relay.getTask(a.id).status === "completed", 4000);
    assert.equal(receipts().length, 1);
    bGate.resolve();
    await waitUntil(() => f.relay.getTask(follow.id).status === "completed", 4000);
    assert.equal(f.calls.length, 3);
    assert.ok(f.relay.getTask(follow.id).input.text.includes(instruction));
    assert.match(f.calls[2].text, /reports\/design\.md/);
    assert.equal(parent.groupConcurrentRounds, undefined);
  } finally { aGate.resolve(); bGate.resolve(); }
});

test("a public request with an ambiguous engine alias explains why no teammate was started", { timeout: 12000 }, async t => {
  const { relay, project, calls } = createFixture(t, { onTurn: async () => ({
    status: "completed", completed: { status: "completed" }, text: "@反重力 请验收版本\n@反重力 请复审人物", turnId: "ambiguous",
  }) });
  const members = [
    { name: "Codex", engine: "codex" },
    { name: "美术", engine: "antigravity" },
    { name: "质检", engine: "antigravity" },
  ];
  const space = relay.createSpace({ name: "Review", mode: "mention", folders: [project], members }).space;
  const parent = relay.createSession({ spaceId: space.id, project, engine: "codex" });
  relay.enqueueTask({ sessionId: parent.id, memberId: space.members[0].id, text: "完成后安排验收" });
  await waitUntil(() => parent.groupChat.status === "completed" && !parent.busy, 6000);
  assert.equal(calls.length, 1);
  const notices = parent.messages.filter(m => m.kind === "group_notice");
  assert.equal(notices.length, 1);
  assert.match(notices[0].text, /@反重力.*完整成员名/);
  assert.equal(parent.groupChat.dispatchedCount, 1);
});

test("a failed public enqueue leaves room for the final review request, then deduplicates aliases", { timeout: 12000 }, async t => {
  const hold = deferred();
  const replies = ["@反重力（Antigravity）请验收 V23.1", "@GPT 请修复穿模", "@Antigravity 请验收 V23.1"];
  const { relay, project, calls } = createFixture(t, { onTurn: async rec => {
    if (rec.idx === 1) await hold.promise;
    return { status: "completed", completed: { status: "completed" }, text: replies[rec.idx - 1] || "停止", turnId: "t-" + rec.idx };
  } });
  const members = [{ name: "Codex", engine: "codex" }, { name: "Antigravity", engine: "antigravity" }];
  const space = relay.createSpace({ name: "Review", mode: "mention", freeMaxTurns: 3, folders: [project], members }).space;
  const parent = relay.createSession({ spaceId: space.id, project, engine: "codex" });
  const first = relay.enqueueTask({ sessionId: parent.id, memberId: space.members[0].id, text: "完成后安排验收" });
  const switching = relay.isSwitchExecutionActive;
  try {
    await waitUntil(() => calls.length === 1, 4000);
    const lane = relay.getSession(first.laneSessionId);
    relay.isSwitchExecutionActive = id => id !== first.laneSessionId;
    relay._onGroupPublicMessage(lane, relay.getJob(lane.id), replies[0]);
    assert.match(parent.messages.at(-1).text, /无法自动唤醒 Antigravity.*切换模型/);
    assert.equal(parent.groupChat.dispatchedCount, 1, "a rejected attempt must not consume a turn");
    assert.equal(parent.groupChat.handoffs?.length || 0, 0);
  } finally {
    relay.isSwitchExecutionActive = switching;
    hold.resolve();
  }
  await waitUntil(() => parent.groupChat.status !== "active" && !parent.busy, 6000);
  assert.equal(parent.groupChat.status, "completed");
  assert.equal(parent.groupChat.dispatchedCount, 3);
  assert.equal(calls.length, 3);
  assert.match(calls[0].text, /Antigravity.*@成员名 请接手/);
  assert.match(calls[1].text, /@Codex 请接手/);
  assert.match(calls[2].text, /@GPT 请修复穿模/);
  assert.equal(parent.messages.filter(m => m.kind === "group_turn" && m.taskId).length, 2);
});

test("a direct ACP final can hand off and the same instruction cannot bounce around the group", { timeout: 12000 }, async t => {
  const f = createFixture(t, { onTurn: async rec => ({
    status: "completed", completed: { status: "completed" }, turnId: "t-" + rec.idx,
    text: rec.engine === "codex" ? "@Antigravity 请接前端" : "@Codex 请复核接口",
  }) });
  const members = [{ name: "Codex", engine: "codex" }, { name: "Antigravity", engine: "antigravity" }];
  const sp = f.relay.createSpace({ name: "ACP handoff", mode: "mention", freeMaxTurns: 10, folders: [f.project], members }).space;
  const parent = f.relay.createSession({ spaceId: sp.id, project: f.project, engine: "antigravity", memberId: sp.members[1].id });
  // An existing named conversation can still physically own the ACP thread.
  await f.relay.send(parent.id, "建立旧版点名群绑定", { engine: "antigravity", memberId: sp.members[1].id });
  const original = f.relay.enqueueTask({ sessionId: parent.id, memberId: sp.members[1].id, allowAutoMention: false, text: "处理界面" });
  assert.equal(f.relay.getTask(original.id).sessionId, parent.id);
  await waitUntil(() => parent.groupChat?.status === "completed" && !parent.busy, 6000);
  assert.equal(f.calls.length, 4);
  assert.equal(parent.groupChat.dispatchedCount, 3);
  const receipts = parent.messages.filter(m => m.kind === "group_turn" && m.taskId);
  assert.deepEqual(receipts.map(m => m.groupTurn.targetMemberId), [sp.members[0].id, sp.members[1].id]);
  assert.match(f.relay.getTask(receipts[0].taskId).input.text, /请复核接口/);
});

test("spaces CRUD accepts mode=free and validates freeMaxTurns (1..20)", { timeout: 10000 }, async (t) => {
  const f = createFixture(t);
  const created = f.relay.createSpace({
    name: "自由群聊室",
    folders: [f.project],
    mode: "free",
    freeMaxTurns: 8,
    members: [
      { id: "m_be", name: "后端Codex", role: "后端", engine: "codex", executionMode: "project", brief: "负责后端接口", color: "#5e5ce6", shape: "circle" },
      { id: "m_fe", name: "前端小艺", role: "前端", engine: "claude", executionMode: "project", brief: "负责页面样式", color: "#0a84ff", shape: "squircle" },
    ],
  }).space;
  assert.equal(created.mode, "free");
  assert.equal(created.freeMaxTurns, 8);

  const patched = f.relay.patchSpace(created.id, { freeMaxTurns: 12, expectedRevision: created.revision }).space;
  assert.equal(patched.freeMaxTurns, 12);

  assert.throws(
    () => f.relay.patchSpace(created.id, { freeMaxTurns: 0, expectedRevision: patched.revision }),
    (err) => err.statusCode === 400 && /freeMaxTurns/.test(err.message)
  );
  assert.throws(
    () => f.relay.patchSpace(created.id, { freeMaxTurns: 25, expectedRevision: patched.revision }),
    (err) => err.statusCode === 400 && /freeMaxTurns/.test(err.message)
  );
});

test("free group chat runs BOTH members IN TRUE PARALLEL and mirrors live directly into one normal chat without waiting or fanout cards", { timeout: 10000 }, async (t) => {
  const codexStarted = deferred();
  const releaseCodex = deferred();
  const f = createFixture(t, {
    onTurn: async (rec) => {
      if (rec.engine === "codex") {
        codexStarted.resolve();
        // Hold Codex open! Supervisor (Antigravity) MUST receive message & finish BEFORE Codex finishes!
        await releaseCodex.promise;
        return { status: "completed", completed: { status: "completed" }, text: "Codex 已完成核心代码修改。", turnId: "t-codex" };
      }
      return { status: "completed", completed: { status: "completed" }, text: "Antigravity 收到，正在实时监工 Codex！", turnId: "t-ag" };
    },
  });
  const sp = f.relay.createSpace({
    name: "并行群聊室",
    folders: [f.project],
    mode: "free",
    freeMaxTurns: 6,
    members: [
      { id: "m_be", name: "Codex", role: "审查兼后端工程师", engine: "codex", executionMode: "project", brief: "专注后端实现", color: "#5e5ce6", shape: "circle" },
      { id: "m_fe", name: "Antigravity", role: "前端审美以及主控", engine: "antigravity", executionMode: "full", brief: "负责前端与监工", color: "#0a84ff", shape: "squircle" },
    ],
  }).space;
  const session = f.relay.createSession({ project: f.project, spaceId: sp.id, engine: "codex", executionMode: "project" });

  const receipt = f.relay.enqueueTask({
    sessionId: session.id,
    text: "GPT干活，neon监工，不要一直测试打转",
    groupBroadcast: true,
    clearDraft: true,
  });

  // Receipt stays bound to parent sessionId so frontend validateSubmissionReceipt succeeds cleanly
  assert.equal(receipt.sessionId, session.id);
  assert.equal(receipt.groupTaskIds.length, 2);
  const waiting = session.messages.filter(m => m.role === "agent");
  assert.ok(waiting.every(m => m.deliveryState === "queued" && m.startedAt === null));

  // Wait for Codex to enter runTurn AND Antigravity to COMPLETELY FINISH while Codex is STILL BLOCKED!
  await codexStarted.promise;
  await waitUntil(() => {
    const agMsg = session.messages.find((m) => m.role === "agent" && m.memberId === sp.members[1].id);
    return agMsg && agMsg.status === "completed";
  }, 4000);

  // Prove TRUE PARALLELISM: Antigravity finished while Codex is STILL streaming on the SAME normal chat!
  const codexMsgMid = session.messages.find((m) => m.role === "agent" && m.memberId === sp.members[0].id);
  const agMsgMid = session.messages.find((m) => m.role === "agent" && m.memberId === sp.members[1].id);
  assert.equal(codexMsgMid.status, "streaming", "Codex is still running while Antigravity already replied!");
  assert.equal(codexMsgMid.deliveryState, "accepted");
  assert.equal(codexMsgMid.nativeRun.attemptId, codexMsgMid.laneMessageId);
  assert.equal(agMsgMid.status, "completed");
  assert.equal(agMsgMid.text, "Antigravity 收到，正在实时监工 Codex！");
  assert.equal(session.busy, true);

  // Verify Antigravity knew at t=0 that Codex is running in parallel alongside it, and has NO rigid edit ban
  const agCall = f.calls.find((c) => c.engine !== "codex");
  assert.match(agCall.text, /本轮与你同时收到本条消息、正在并行处理的队友：Codex（审查兼后端工程师）/);
  assert.match(agCall.text, /不会硬性禁止你修改或执行/);
  assert.match(agCall.text, /监工/);
  assert.match(agCall.text, /分支|worktree/);

  // Now release Codex and wait for full round completion
  releaseCodex.resolve();
  await waitUntil(() => !session.busy && session.groupChat && session.groupChat.status === "completed", 4000);

  // Zero workflows, zero fanout cards, 1 clean user bubble (NO member brief text inside user bubble!), 2 mirrored agent messages
  assert.equal(Object.keys(f.relay.store.state.workflows || {}).length, 0);
  assert.equal(session.messages.filter((m) => m.role === "fanout").length, 0);
  const userMsgs = session.messages.filter((m) => m.role === "user");
  assert.equal(userMsgs.length, 1);
  assert.equal(userMsgs[0].text, "GPT干活，neon监工，不要一直测试打转");
  const agents = session.messages.filter((m) => m.role === "agent");
  assert.equal(agents.length, 2);
  assert.equal(agents[0].status, "completed");
  assert.equal(agents[0].text, "Codex 已完成核心代码修改。");
  assert.equal(agents[1].status, "completed");
});

test("a cancelled lane task updates its queued parent placeholder without creating a native attempt", async t => {
  const f = createFixture(t);
  const sp = f.relay.createSpace({ name: "queued", mode: "free", folders: [f.project],
    members: ["first", "second"].map(name => ({ name, engine: "codex", executionMode: "project" })) }).space;
  const parent = f.relay.createSession({ spaceId: sp.id, project: f.project, engine: "codex", executionMode: "project" });
  const receipt = f.relay.enqueueTask({ sessionId: parent.id, text: "synthetic", groupBroadcast: true });
  const reply = parent.messages.find(m => m.role === "agent" && m.taskId === receipt.groupTaskIds[1]);
  assert.equal(reply.deliveryState, "queued");
  await f.relay.cancelTask(reply.taskId);
  assert.equal(reply.status, "interrupted");
  assert.equal(reply.deliveryState, "not_delivered");
  assert.equal(reply.startedAt, null);
  assert.equal(reply.laneMessageId, null);
  assert.ok(reply.finishedAt);
  await waitUntil(() => !parent.busy, 4000);
});

test("a group subscriber catches up after backpressure without another engine event or parent task", async t => {
  const f = createFixture(t);
  const parent = f.relay.createSession({ project: f.project, engine: "codex" });
  const lane = f.relay.createSession({ project: f.project, engine: "codex", parentSessionId: parent.id });
  parent.groupLanes = { member: lane.id };
  lane.groupLane = { parentSessionId: parent.id, memberId: "member" };
  lane.busy = true;
  const source = { id: "source", role: "agent", text: "", deliveryState: "preparing", status: "streaming" };
  lane.messages.push(source);
  f.relay.emitSession(lane);
  assert.equal(parent.busy, true);
  assert.ok(!f.relay.getJob(parent.id));
  const frames = [];
  const sink = { writableLength: 512 * 1024, write(raw) { frames.push(raw); return true; } };
  const off = f.relay.subscribe(parent.id, sink, { patch: true });
  t.after(off);
  Object.assign(source, { deliveryState: "accepted", text: "live output", nativeRun: { attemptId: source.id } });
  f.relay.touchSession(lane);
  f.relay.emitSessionSoon(lane, source.id, { now: true });
  f.relay.emitSessionSoon(parent, null, { now: true });
  assert.deepEqual(frames, []);
  sink.writableLength = 0;
  await waitUntil(() => frames.some(frame => frame.startsWith("event: session\n") && frame.includes("live output")), 2000);
  lane.busy = false;
});

test("group submission pushes just the new user message and member placeholders to an up-to-date subscriber", async t => {
  const f = createFixture(t);
  const space = f.relay.createSpace({ name: "long group", mode: "free", folders: [f.project],
    members: ["codex", "claude"].map(engine => ({ name: engine, engine, executionMode: "project" })) }).space;
  const parent = f.relay.createSession({ spaceId: space.id, project: f.project, engine: "codex" });
  parent.messages.push({ id: "old", role: "agent", status: "completed", text: "X".repeat(1024 * 1024) });
  f.relay.touchSession(parent);
  f.relay.emitSession(parent);
  const frames = [];
  const off = f.relay.subscribe(parent.id, { write(raw) { frames.push(raw); return true; } }, { patch: true });
  const receipt = f.relay.enqueueTask({ sessionId: parent.id, groupBroadcast: true, text: "new user message", clientRequestId: "group-submit-1" });
  off();
  const frame = frames.findLast(raw => /^event: session(?:-patch)?\n/.test(raw));
  assert.ok(frame, "the subscribed group saw the new round");
  assert.equal(frame.split("\n", 1)[0], "event: session-patch");
  const payload = JSON.parse(frame.split("\ndata: ")[1]);
  assert.deepEqual(payload.messages.map(m => m.role), ["user", "agent", "agent"]);
  assert.deepEqual(payload.messages.slice(1).map(m => m.taskId), receipt.groupTaskIds);
  for (const id of receipt.groupTaskIds) assert.equal(f.relay.getTask(id).groupTurn.parentClientRequestId, "group-submit-1");
  assert.ok(!payload.messages.some(m => m.id === "old"));
  assert.ok(Buffer.byteLength(frame) < 16 * 1024);
  await waitUntil(() => !parent.busy, 8000);
});

test("on restart stale parent placeholders recover only matching lane replies and their task outcomes", t => {
  const f = createFixture(t);
  const parent = f.relay.createSession({ project: f.project, engine: "codex" });
  const lane = f.relay.createSession({ project: f.project, engine: "codex", parentSessionId: parent.id });
  parent.groupLanes = { member: lane.id };
  lane.groupLane = { parentSessionId: parent.id, memberId: "member" };
  const tasks = f.relay.store.state.tasks;
  for (const [id, status, sessionId] of [["done", "completed", lane.id], ["cancelled", "cancelled", lane.id], ["wrong", "failed", parent.id]]) {
    tasks[id] = { id, status, sessionId, executionEnded: null, input: {} };
    parent.messages.push({ id: "parent-" + id, role: "agent", taskId: id, laneSessionId: lane.id, laneMessageId: null,
      status: "interrupted", deliveryState: "preparing", text: "" });
  }
  lane.messages.push({ id: "answer", role: "agent", taskId: "done", text: "recovered", status: "completed", deliveryState: "completed",
    finalText: "verified answer", nativeRun: { attemptId: "answer" } });
  const restored = createFixture(t, { savedState: f.relay.store.state }).relay.getSession(parent.id);
  const [done, cancelled, wrong] = restored.messages;
  assert.equal(done.id, "parent-done");
  assert.equal(done.laneMessageId, "answer");
  assert.equal(done.finalText, "verified answer");
  assert.equal(done.nativeRun.attemptId, "answer");
  assert.equal(cancelled.deliveryState, "not_delivered");
  assert.equal(cancelled.startedAt, null);
  assert.equal(wrong.deliveryState, "preparing");
});

test("coalesced updates include every changed reply and a parent push never emits the lane's task event", async t => {
  const { relay, project } = createFixture(t);
  const parent = relay.createSession({ project, engine: "codex" });
  const lane = relay.createSession({ project, engine: "codex", parentSessionId: parent.id });
  parent.groupLanes = { member: lane.id };
  lane.groupLane = { parentSessionId: parent.id, memberId: "member" };
  for (const id of ["earlier", "later"]) {
    relay.store.state.tasks[id] = { id, sessionId: lane.id, status: "completed", input: {} };
    lane.messages.push({ id, role: "agent", taskId: id, status: "completed", text: "" });
  }
  relay.emitSession(lane);
  let taskEvents = 0;
  t.after(relay.subscribeTask("later", { write() { taskEvents++; } }));
  relay.emitSession(parent);
  assert.equal(taskEvents, 0);
  const frames = [];
  t.after(relay.subscribe(parent.id, { write(raw) {
    if (raw.startsWith("event: session")) frames.push(JSON.parse(/^data: (.+)$/m.exec(raw)[1]));
  } }, { patch: true }));
  lane.messages[0].text = "first new text";
  lane.messages[1].text = "second new text";
  relay._mirrorGroupLane(lane, { messageIds: new Set(["earlier", "later"]) });
  await waitUntil(() => frames.length > 0, 2000);
  const frame = frames.at(-1);
  assert.deepEqual((frame.messages || frame.session.messages).map(m => m.text), ["first new text", "second new text"]);
  assert.equal(taskEvents, 0);
});

test("member brief and full group rules are sent ONLY ONCE per native session, skipped on Turn 2+, and refreshed on edit or /compact", { timeout: 10000 }, async (t) => {
  const f = createFixture(t, {
    onTurn: async (rec) => ({
      status: "completed",
      completed: { status: "completed" },
      text: `${rec.engine}-round-${rec.idx}`,
      turnId: `t-${rec.idx}`,
    }),
  });
  const sp = f.relay.createSpace({
    name: "省流去重群",
    folders: [f.project],
    mode: "free",
    members: [
      { id: "m_be", name: "后端Codex", role: "后端", engine: "codex", executionMode: "project", brief: "UNIQUE_BACKEND_BRIEF_V1", color: "#5e5ce6", shape: "circle" },
      { id: "m_fe", name: "前端小艺", role: "前端", engine: "claude", executionMode: "project", brief: "UNIQUE_FRONTEND_BRIEF_V1", color: "#0a84ff", shape: "squircle" },
    ],
  }).space;
  const session = f.relay.createSession({ project: f.project, spaceId: sp.id, engine: "codex", executionMode: "project" });

  // Round 1: both receive their brief AND full group rules ONCE
  f.relay.enqueueTask({ sessionId: session.id, text: "第一轮任务", groupBroadcast: true });
  await waitUntil(() => f.calls.length === 2 && !session.busy, 4000);
  const r1Codex = f.calls.find((c) => c.engine === "codex");
  const r1Claude = f.calls.find((c) => c.engine !== "codex");
  assert.match(r1Codex.text, /UNIQUE_BACKEND_BRIEF_V1/);
  assert.match(r1Codex.text, /【团队群聊协作｜省流去重群】/);
  assert.match(r1Claude.text, /UNIQUE_FRONTEND_BRIEF_V1/);
  assert.match(r1Claude.text, /【团队群聊协作｜省流去重群】/);

  // Round 2: NEITHER repeats member.brief OR the full group rules wall; BOTH receive teammate's Round 1 reply!
  f.relay.enqueueTask({ sessionId: session.id, text: "第二轮追问", groupBroadcast: true });
  await waitUntil(() => f.calls.length === 4 && !session.busy, 4000);
  const r2Calls = f.calls.slice(2);
  const r2Codex = r2Calls.find((c) => c.engine === "codex");
  const r2Claude = r2Calls.find((c) => c.engine !== "codex");
  assert.doesNotMatch(r2Codex.text, /UNIQUE_BACKEND_BRIEF_V1/, "Turn 2 must NOT resend unchanged member brief");
  assert.doesNotMatch(r2Codex.text, /【团队群聊协作｜省流去重群】/, "Turn 2 must NOT resend full group rules wall");
  assert.doesNotMatch(r2Claude.text, /UNIQUE_FRONTEND_BRIEF_V1/, "Turn 2 must NOT resend unchanged member brief");
  assert.doesNotMatch(r2Claude.text, /【团队群聊协作｜省流去重群】/, "Turn 2 must NOT resend full group rules wall");
  // Cross-member history from Round 1 is delivered to the other teammate!
  assert.match(r2Codex.text, /\[前端小艺（前端）\]/);
  assert.match(r2Claude.text, /\[后端Codex（后端）\]/);

  // Edit Member 1's brief -> Round 3 delivers the UPDATED brief ONCE, then Round 4 skips it again!
  const updatedMembers = sp.members.map((m, idx) => (idx === 0 ? { ...m, brief: "UNIQUE_BACKEND_BRIEF_V2" } : m));
  f.relay.patchSpace(sp.id, { members: updatedMembers, expectedRevision: sp.revision });

  f.relay.enqueueTask({ sessionId: session.id, memberId: sp.members[0].id, text: "第三轮测试新设定" });
  await waitUntil(() => f.calls.length === 5 && !session.busy, 4000);
  assert.match(f.calls[4].text, /UNIQUE_BACKEND_BRIEF_V2/, "Updated brief must be sent once");

  f.relay.enqueueTask({ sessionId: session.id, memberId: sp.members[0].id, text: "第四轮不再重复" });
  await waitUntil(() => f.calls.length === 6 && !session.busy, 4000);
  assert.doesNotMatch(f.calls[5].text, /UNIQUE_BACKEND_BRIEF_V2/, "Updated brief must not repeat on subsequent turn");
});

test("single-member mention space also deduplicates member.brief on Turn 2+ and refreshes after compact", { timeout: 10000 }, async (t) => {
  const f = createFixture(t);
  const sp = f.relay.createSpace({
    name: "点名省流组",
    folders: [f.project],
    mode: "mention",
    members: [
      { id: "m_only", name: "后端Codex", role: "后端", engine: "codex", executionMode: "project", brief: "SINGLE_BRIEF_ONCE", color: "#5e5ce6", shape: "circle" },
    ],
  }).space;
  const session = f.relay.createSession({ project: f.project, spaceId: sp.id, memberId: sp.members[0].id, engine: "codex", executionMode: "project" });

  f.relay.enqueueTask({ sessionId: session.id, memberId: sp.members[0].id, text: "第一句" });
  await waitUntil(() => f.calls.length === 1 && !session.busy, 4000);
  assert.match(f.calls[0].text, /SINGLE_BRIEF_ONCE/);

  f.relay.enqueueTask({ sessionId: session.id, memberId: sp.members[0].id, text: "第二句" });
  await waitUntil(() => f.calls.length === 2 && !session.busy, 4000);
  assert.doesNotMatch(f.calls[1].text, /SINGLE_BRIEF_ONCE/);
  // Second user message in session.messages does NOT carry member brief either -> clean bubble!
  const users = session.messages.filter((m) => m.role === "user");
  assert.equal(users[1].text, "第二句");

  // Simulate native compaction -> brief refreshes once
  session.nativeCompactSeq = (session.nativeCompactSeq || 0) + 1;
  f.relay.enqueueTask({ sessionId: session.id, memberId: sp.members[0].id, text: "压缩后第一句" });
  await waitUntil(() => f.calls.length === 3 && !session.busy, 4000);
  assert.match(f.calls[2].text, /SINGLE_BRIEF_ONCE/);
});

test("free mode @member auto-delegation wakes teammates live and enforces freeMaxTurns cap with system notice", { timeout: 10000 }, async (t) => {
  const f = createFixture(t, {
    onTurn: async (rec) => {
      if (rec.idx === 1) return { status: "completed", completed: { status: "completed" }, text: "后端写好了，请 @前端小艺 接着做 UI。", turnId: "t1" };
      if (rec.idx === 2) return { status: "completed", completed: { status: "completed" }, text: "UI 做好了，请 @后端Codex 复核一下接口字段。", turnId: "t2" };
      if (rec.idx === 3) return { status: "completed", completed: { status: "completed" }, text: "字段对齐了，麻烦 @前端小艺 再看一眼。", turnId: "t3" };
      return { status: "completed", completed: { status: "completed" }, text: "收到。", turnId: `t${rec.idx}` };
    },
  });
  const sp = f.relay.createSpace({
    name: "自由接力组",
    folders: [f.project],
    mode: "free",
    freeMaxTurns: 3,
    members: [
      { id: "m_be", name: "后端Codex", role: "后端", engine: "codex", executionMode: "project", brief: "", color: "#5e5ce6", shape: "circle" },
      { id: "m_fe", name: "前端小艺", role: "前端", engine: "claude", executionMode: "project", brief: "", color: "#0a84ff", shape: "squircle" },
    ],
  }).space;
  const session = f.relay.createSession({ project: f.project, spaceId: sp.id, engine: "codex", executionMode: "project" });

  f.relay.enqueueTask({ sessionId: session.id, memberId: sp.members[0].id, text: "做一个设置页开关" });
  await waitUntil(() => session.groupChat && session.groupChat.status === "limit_reached" && !session.busy, 4000);

  assert.equal(f.calls.length, 3);
  const handoffChips = session.messages.filter((m) => m.role === "user" && m.kind === "group_turn" && m.groupTurn && m.groupTurn.kind === "handoff");
  assert.equal(handoffChips.length, 2);
  assert.equal(handoffChips[0].groupTurn.fromMemberName, "后端Codex");
  assert.equal(handoffChips[1].groupTurn.fromMemberName, "前端小艺");

  const notices = session.messages.filter((m) => m.role === "system" && m.kind === "group_notice");
  assert.equal(notices.length, 1);
  assert.match(notices[0].text, /已达上限（3 轮）/);
});

test("stopping a parallel group chat stops ALL active lanes immediately", { timeout: 10000 }, async (t) => {
  const startedA = deferred();
  const startedB = deferred();
  const releaseA = deferred();
  const releaseB = deferred();
  const f = createFixture(t, {
    onTurn: async (rec) => {
      if (rec.engine === "codex") {
        startedA.resolve();
        await releaseA.promise;
        return { status: "interrupted", completed: { status: "interrupted" }, text: "A 停止", turnId: "ta" };
      }
      startedB.resolve();
      await releaseB.promise;
      return { status: "interrupted", completed: { status: "interrupted" }, text: "B 停止", turnId: "tb" };
    },
  });
  const sp = f.relay.createSpace({
    name: "并行停止组",
    folders: [f.project],
    mode: "free",
    members: [
      { id: "m1", name: "成员甲", engine: "codex", executionMode: "project", brief: "", color: "#5e5ce6", shape: "circle" },
      { id: "m2", name: "成员乙", engine: "claude", executionMode: "project", brief: "", color: "#0a84ff", shape: "squircle" },
    ],
  }).space;
  const session = f.relay.createSession({ project: f.project, spaceId: sp.id, engine: "codex", executionMode: "project" });

  f.relay.enqueueTask({ sessionId: session.id, text: "同时开干", groupBroadcast: true });
  await Promise.all([startedA.promise, startedB.promise]);

  const stopRes = await f.relay.stop(session.id);
  assert.equal(stopRes.requested, true);
  assert.equal(session.groupChat.status, "stopped");

  releaseA.resolve();
  releaseB.resolve();
  await waitUntil(() => !session.busy, 3000);
});

test("parallel @全体成员 in mention mode runs BOTH members simultaneously without auto-mention ping-pong", { timeout: 10000 }, async (t) => {
  const f = createFixture(t, {
    onTurn: async (rec) => ({
      status: "completed",
      completed: { status: "completed" },
      text: rec.engine === "codex" ? "甲已回复，附带提到 @成员乙" : "乙已回复，附带提到 @成员甲",
      turnId: `t-${rec.idx}`,
    }),
  });
  const sp = f.relay.createSpace({
    name: "点名并行组",
    folders: [f.project],
    mode: "mention",
    members: [
      { id: "m1", name: "成员甲", engine: "codex", executionMode: "project", brief: "", color: "#5e5ce6", shape: "circle" },
      { id: "m2", name: "成员乙", engine: "claude", executionMode: "project", brief: "", color: "#0a84ff", shape: "squircle" },
    ],
  }).space;
  const session = f.relay.createSession({ project: f.project, spaceId: sp.id, engine: "codex", executionMode: "project" });

  f.relay.enqueueTask({
    sessionId: session.id,
    text: "一起审查这个改动",
    groupMembers: [sp.members[0].id, sp.members[1].id],
  });

  await waitUntil(() => f.calls.length === 2 && !session.busy && session.groupChat.status === "completed", 4000);
  await new Promise((r) => setTimeout(r, 60));

  assert.equal(f.calls.length, 2, "mention mode inline @all must finish after listed members without auto-mention ping-pong");
  assert.equal(Object.keys(f.relay.store.state.workflows || {}).length, 0);
  assert.doesNotMatch(f.calls[0].text, /自由分工与接力/);
});

test("ACP + Codex parallel group chat forwards image attachments to both lanes without 409 and lists artifacts on parent", { timeout: 10000 }, async (t) => {
  const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==";
  const f = createFixture(t, {
    onTurn: async (rec) => ({
      status: "completed",
      completed: { status: "completed" },
      text: rec.engine === "codex" ? "Codex 已看图。" : "Antigravity 已看图。",
      turnId: `t-${rec.idx}`,
    }),
  });
  const sp = f.relay.createSpace({
    name: "带图并行组",
    folders: [f.project],
    mode: "free",
    members: [
      { id: "m_ag", name: "Antigravity", engine: "antigravity", executionMode: "full", brief: "负责界面", color: "#0a84ff", shape: "squircle" },
      { id: "m_cx", name: "Codex", engine: "codex", executionMode: "project", brief: "负责后端", color: "#5e5ce6", shape: "circle" },
    ],
  }).space;
  const session = f.relay.createSession({ project: f.project, spaceId: sp.id, engine: "antigravity", executionMode: "full" });
  const img = f.relay.addAttachment(session.id, { name: "ui.png", mime: "image/png", data: PNG });

  f.relay.afterTurn = async (sess, agentMsg) => {
    const id = `art_${sess.id}`;
    f.relay.store.state.artifacts[id] = { id, sessionId: sess.id, relPath: `${agentMsg.engine}.js`, action: "modified", createdAt: new Date().toISOString() };
    agentMsg.artifacts = [id];
    return { ids: [id] };
  };
  f.relay.patchSettings({ autoCollectArtifacts: true });

  const prepared = await f.relay.prepareImageInput(session.id, {
    text: "帮我看看这张图",
    attachments: [img.id],
    groupBroadcast: true,
    groupMembers: [sp.members[0].id, sp.members[1].id],
  });
  f.relay.enqueueTask({ ...prepared, sessionId: session.id, clearDraft: true });

  await waitUntil(() => f.calls.length === 2 && !session.busy && session.groupChat.status === "completed", 4000);
  const agCall = f.calls.find((c) => c.engine !== "codex");
  assert.equal(agCall.hasImage, true, "ACP lane received the copied verified image");

  // Parent session's listArtifacts aggregates artifacts from all group lanes
  const listed = f.relay.listArtifacts(session.id);
  assert.equal(listed.artifacts.length, 2);
});

test("recalling a queued member image returns a parent-owned binding and replays after lane cleanup", { timeout: 10000 }, async t => {
  const gate = deferred(), { relay, project, calls } = createFixture(t, { onTurn: async () => {
    await gate.promise;
    return { status: "completed", text: "done" };
  } });
  const space = relay.createSpace({ name: "recall", mode: "free", folders: [project], members: [
    { name: "A", engine: "codex", executionMode: "project" }, { name: "B", engine: "claude", executionMode: "project" }
  ] }).space;
  const parent = relay.createSession({ project, spaceId: space.id, engine: "codex" });
  const send = body => relay.enqueueTask({ sessionId: parent.id, memberId: space.members[0].id, ...body });
  try {
    send({ text: "occupy member" });
    await waitUntil(() => calls.length === 1);
    const original = relay.addAttachment(parent.id, { name: "queued.png", mime: "image/png",
      data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==" });
    const q = send({ text: "inspect", attachments: [original.id] });
    const lane = relay.getTask(q.id), [copy] = lane.input.attachments;
    assert.notEqual(lane.sessionId, parent.id);
    assert.notEqual(copy, original.id);
    const absPath = relay.files.absPath;
    const recall = () => relay.recallQueuedTaskAsync(q.id, { sessionId: parent.id, draftText: "keep" });
    try {
      relay.files.absPath = id => { assert.notEqual(id, copy, "a proven original needs no lane byte read"); return absPath(id); };
      const receipt = await recall();
      assert.deepEqual(receipt.draft.attachmentBindings, [{ sourceId: copy, draftId: original.id }]);
      assert.deepEqual(receipt.draft.attachments.map(a => [a.id, a.sessionId]), [[original.id, parent.id]]);
      assert.equal(parent.draft, "inspect\nkeep");
      relay.files.absPath = absPath;
      relay.files.remove(copy, lane.sessionId);
      const replay = await recall();
      assert.deepEqual(replay.draft, receipt.draft);
      assert.equal(parent.draft, "inspect\nkeep");
    } finally { relay.files.absPath = absPath; }
    const ref = relay.addAttachment(parent.id, { name: "notes.txt", mime: "text/plain", data: Buffer.from("notes").toString("base64") });
    const legacy = send({ text: "older queue", attachments: [original.id, ref.id], references: [ref.id] });
    const oldTask = relay.store.state.tasks[legacy.id];
    const laneImage = oldTask.input.attachments.find(id => relay.files.get(id).kind === "image");
    const [laneRef] = oldTask.input.references;
    assert.ok(oldTask.input.attachments.includes(laneRef), "new dispatch copies an @ reference only once");
    // Persisted tasks from earlier versions may have no copy evidence and separate reference IDs.
    delete oldTask.recallAttachmentBindings;
    oldTask.input.attachments = [laneImage];
    const restoreLegacy = () => relay.recallQueuedTaskAsync(legacy.id, { sessionId: parent.id });
    const bytes = relay.files.readBuffer(laneImage), imagePath = relay.files.absPath(laneImage);
    fs.writeFileSync(imagePath, Buffer.alloc(bytes.length));
    await assert.rejects(restoreLegacy, err => err.statusCode === 409);
    assert.equal(oldTask.status, "queued");
    fs.writeFileSync(imagePath, bytes);
    const legacyReceipt = await restoreLegacy();
    const [restoredImage, restoredRef] = legacyReceipt.draft.attachments;
    assert.notEqual(restoredImage.id, original.id, "old copies have no proof of the original parent's ID");
    assert.equal(restoredImage.sessionId, parent.id);
    assert.equal(restoredImage.sha256, relay.files.get(original.id).sha256);
    assert.deepEqual(legacyReceipt.draft.attachmentBindings, [
      { sourceId: laneImage, draftId: restoredImage.id }, { sourceId: laneRef, draftId: restoredRef.id }
    ]);
    assert.deepEqual(legacyReceipt.draft.references, [restoredRef.id]);
    assert.deepEqual((await restoreLegacy()).draft, legacyReceipt.draft);
  } finally { gate.resolve(); }
  await waitUntil(() => !parent.busy);
});

test("native Skill and MCP selections run only in their owning group member lane", async t => {
  const { relay, project, calls } = createFixture(t);
  const space = relay.createSpace({ name: "team", mode: "free", folders: [project], members: [
    { name: "Alice", engine: "codex", executionMode: "project" },
    { name: "Bob", engine: "codex", executionMode: "project" }
  ] }).space;
  const parent = relay.createSession({ project, spaceId: space.id, engine: "codex" });
  const body = { sessionId: parent.id, text: "Apply selected resources" };
  for (const invalid of [{ skillNames: "guide" }, { mcpServerNames: [null] }]) {
    assert.throws(() => relay.enqueueTask({ ...body, ...invalid }), { statusCode: 400 });
  }
  assert.equal(parent.messages.length, 0);
  relay.enqueueTask({ ...body, groupBroadcast: true });
  await waitUntil(() => !parent.busy, 4000);
  const [alice, bob] = space.members;
  const scope = { engine: "codex", sessionId: parent.groupLanes[alice.id] };
  const catalog = await relay.prepareCapabilityCatalog(scope);
  const skill = catalog.skills.find(row => row.sessionOnly && row.displayName === "guide");
  const tool = catalog.mcp.find(row => row.sessionOnly && row.displayName === "design")?.toolChoices[0];
  assert.ok(skill?.available && tool?.name);
  const resources = { skillNames: [skill.name], mcpServerNames: [tool.name] };
  const before = parent.messages.length;
  const taskCount = Object.keys(relay.store.state.tasks).length;
  for (const target of [{ groupBroadcast: true }, { memberId: bob.id }]) {
    assert.throws(() => relay.enqueueTask({ ...body, ...resources, ...target }), { statusCode: 409 });
  }
  assert.equal(parent.messages.length, before);
  assert.equal(Object.keys(relay.store.state.tasks).length, taskCount);
  assert.equal(calls.length, 2);
  const request = { ...body, ...resources, memberId: alice.id, clientRequestId: "group-native-selection" };
  const receipt = relay.enqueueTask(request);
  assert.equal(relay.enqueueTask(request).id, receipt.id);
  await waitUntil(() => !parent.busy, 4000);
  assert.equal(calls.length, 3, parent.messages.at(-1)?.error);
  assert.equal(calls.at(-1).input.find(part => part.type === "skill").name, "guide");
  assert.match(calls.at(-1).text, /design \/ read/);
});

test("one shared Skill selected for a mixed group survives waiting for a free scheduler slot", async t => {
  const { relay, project, calls } = createFixture(t, { sharedSkills: true });
  relay.patchSettings({ maxConcurrentTasks: 1 });
  const directory = path.join(project, "skills", "shared-guide");
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, "SKILL.md"), "---\nname: shared-guide\ndescription: for both members\n---\nFollow the synthetic shared checklist.\n");
  const space = relay.createSpace({ name: "mixed", mode: "free", folders: [project], members: [
    { name: "Writer", engine: "codex", executionMode: "project" },
    { name: "Reviewer", engine: "antigravity", executionMode: "project" }
  ] }).space;
  const parent = relay.createSession({ project, spaceId: space.id, engine: "codex" });
  const catalog = await relay.prepareCapabilityCatalog({ sessionId: parent.id, engine: "codex" });
  const shared = catalog.skills.find(row => row.displayName === "shared-guide");
  assert.ok(shared?.available);
  const request = { sessionId: parent.id, text: "Read the checklist", groupBroadcast: true, skillNames: [shared.name] };
  await relay.prepareGroupCapabilities(parent.id, request);
  const receipt = relay.enqueueTask(request);
  assert.equal(receipt.groupTaskIds.length, 2);
  await waitUntil(() => !parent.busy, 4000);
  assert.deepEqual(receipt.groupTaskIds.map(id => relay.store.state.tasks[id].status), ["completed", "completed"]);
  assert.equal(calls.find(call => call.engine === "codex").input.find(part => part.type === "skill").name, "shared-guide");
  assert.match(calls.find(call => call.engine !== "codex").text, /Follow the synthetic shared checklist/);
});

test("an incompatible shared MCP on the second recipient rejects a broadcast before either member starts", async t => {
  const { relay, project, calls } = createFixture(t);
  relay.upsertMcp({ name: "shared-events", transport: "sse", url: "https://fixture.invalid/events" });
  const space = relay.createSpace({ name: "mixed", mode: "free", folders: [project], members: [
    { name: "First", engine: "antigravity", executionMode: "project" },
    { name: "Second", engine: "codex", executionMode: "project" }
  ] }).space;
  const parent = relay.createSession({ project, spaceId: space.id, engine: "antigravity" });
  const request = { sessionId: parent.id, text: "Read the events", groupBroadcast: true, mcpServerNames: ["shared-events"] };
  assert.throws(() => relay.enqueueTask(request), /Second.*Codex.*shared-events/);
  assert.equal(parent.messages.length, 0);
  assert.deepEqual(Object.keys(parent.groupLanes || {}), []);
  assert.equal(Object.keys(relay.store.state.tasks).length, 0);
  assert.equal(calls.length, 0);
});

test("a group Swarm submission keeps attachments and text inside the selected Antigravity lane", async t => {
  const f = createFixture(t, { swarm: true, onTurn: async () => ({ status: "completed", text: "See @Codex" }) });
  const sp = f.relay.createSpace({ name: "team", mode: "free", folders: [f.project], members: [
    { name: "Codex", engine: "codex", executionMode: "project" },
    { name: "Agy", engine: "antigravity", executionMode: "full" },
  ] }).space;
  const session = f.relay.createSession({ project: f.project, spaceId: sp.id, engine: "codex" });
  const img = f.relay.addAttachment(session.id, { name: "draft.png", mime: "image/png",
    data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==" });
  const body = { sessionId: session.id, text: "/swarm Inspect @Codex output\nKeep  spacing", attachments: [img.id], clearDraft: true };
  for (const route of [{}, { memberId: sp.members[0].id }, { memberId: sp.members[1].id, groupBroadcast: true },
    { memberId: sp.members[1].id, groupMembers: sp.members.map(m => m.id) }]) {
    assert.throws(() => f.relay.enqueueTask({ ...body, ...route }), { code: "SWARM_MEMBER_REQUIRED" });
  }
  assert.equal(session.messages.length, 0);
  assert.equal(session.draftAttachments[0].id, img.id);
  const selected = { ...body, engine: "antigravity", memberId: sp.members[1].id };
  f.relay.enqueueTask({ ...selected, ...await f.relay.prepareImageInput(session.id, selected) });
  await waitUntil(() => !session.busy, 4000);
  assert.equal(session.groupChat?.status, "completed", JSON.stringify(session.messages.map(m => [m.status, m.errorCode, m.error])));
  assert.deepEqual(Object.keys(session.groupLanes), [sp.members[1].id]);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].hasImage, true);
  assert.ok(f.calls[0].text.startsWith(body.text));
  assert.equal(session.messages.find(m => m.role === "agent").memberId, sp.members[1].id);
});

test("same-directory live supervising across separate sessions receives live touched files and progress text", { timeout: 10000 }, async (t) => {
  const workerStarted = deferred();
  const releaseWorker = deferred();
  const f = createFixture(t, {
    onTurn: async (rec) => {
      if (rec.engine === "codex") {
        workerStarted.resolve();
        await releaseWorker.promise;
        return { status: "completed", completed: { status: "completed" }, text: "已完成修复。", turnId: "t1" };
      }
      return { status: "completed", completed: { status: "completed" }, text: "已监工核对。", turnId: "t2" };
    },
  });
  const s1 = f.relay.createSession({ project: f.project, engine: "codex", executionMode: "project", title: "修复登录超时" });
  const s2 = f.relay.createSession({ project: f.project, engine: "claude", executionMode: "project", title: "实时监工" });

  f.relay.enqueueTask({ sessionId: s1.id, text: "修复 src/login.js" });
  await workerStarted.promise;
  const liveAgentMsg = s1.messages.find((m) => m.role === "agent");
  liveAgentMsg.text = "正在重构 token 刷新重试逻辑";
  liveAgentMsg.execution.items.push({
    type: "fileChange",
    title: "编辑 src/login.js",
    status: "in_progress",
    files: [{ path: "src/login.js", kind: "modified" }],
  });

  f.relay.enqueueTask({ sessionId: s2.id, text: "盯着点前面的改动，帮我监工" });
  await waitUntil(() => f.calls.length === 2, 4000);

  const supPrompt = f.calls[1].text;
  assert.match(supPrompt, /【同目录实时动态｜其他智能体正在此目录工作】/);
  assert.match(supPrompt, /修复登录超时/);
  assert.match(supPrompt, /src\/login\.js/);
  assert.match(supPrompt, /正在重构 token 刷新重试逻辑/);

  releaseWorker.resolve();
  await waitUntil(() => !s1.busy && !s2.busy, 3000);
});

test("stopping Round 1 in a group chat never cancels user follow-up or stops a newly started Round 2 on an already-stopped teammate", { timeout: 10000 }, async (t) => {
  const codexR1Gate = deferred();
  const agyR1Gate = deferred();
  const agyR2Gate = deferred();
  const f = createFixture(t, {
    onTurn: async (rec) => {
      if (rec.engine === "codex" && rec.idx <= 2) {
        await codexR1Gate.promise;
        return { status: "interrupted", completed: { status: "interrupted" }, text: "Codex stopped", turnId: "t_c1" };
      }
      if (rec.engine !== "codex" && rec.idx <= 2) {
        await agyR1Gate.promise;
        return { status: "interrupted", completed: { status: "interrupted" }, text: "", stopReason: "cancelled", turnId: "t_a1" };
      }
      if (rec.engine !== "codex" && rec.text.includes("你看看")) {
        await agyR2Gate.promise;
        return { status: "completed", completed: { status: "completed" }, text: "已收到并完成第二轮处理。", stopReason: "end_turn", turnId: "t_a2" };
      }
      return { status: "completed", completed: { status: "completed" }, text: "ok", stopReason: "end_turn" };
    },
  });
  const sp = f.relay.createSpace({
    name: "停止隔离群",
    folders: [f.project],
    mode: "free",
    members: [
      { id: "m_codex", name: "Codex", role: "后端", engine: "codex", executionMode: "project", brief: "", color: "#ff375f", shape: "circle" },
      { id: "m_agy", name: "Antigravity", role: "前端", engine: "claude", executionMode: "project", brief: "", color: "#0a84ff", shape: "squircle" },
    ],
  }).space;
  const codexId = sp.members[0].id;
  const agyId = sp.members[1].id;
  const session = f.relay.createSession({ project: f.project, spaceId: sp.id, engine: "codex", executionMode: "project" });

  // 1) Round 1 starts on both Codex and Antigravity
  const r1 = f.relay.enqueueTask({ sessionId: session.id, text: "第一轮任务", groupBroadcast: true });
  await waitUntil(() => f.calls.length === 2, 4000);
  const [tCodexR1, tAgyR1] = r1.groupTaskIds;

  // 2) User stops Round 1: Antigravity finishes stopping quickly while Codex stays stopping
  const stopR1 = f.relay.stop(session.id, { expectedTaskIds: [tCodexR1, tAgyR1] });
  agyR1Gate.resolve();
  await stopR1;
  await waitUntil(() => f.relay.getTask(tAgyR1).status === "interrupted", 4000);
  assert.equal(f.relay.getSession(session.groupLanes[codexId]).stopState, "stopping");
  assert.equal(f.relay.getSession(session.groupLanes[agyId]).busy, false);

  // 3) While Codex Round 1 is STILL stopping, user sends "你看看" to Antigravity (Round 2)
  const r2 = f.relay.enqueueTask({ sessionId: session.id, memberId: agyId, text: "你看看" });
  const tAgyR2 = r2.groupTaskIds[0];
  await waitUntil(() => f.calls.length === 3, 4000);
  // Parent stopState must NOT stay stuck at "stopping" while Antigravity Round 2 is actively streaming
  assert.equal(session.stopState, null);

  // 4) A late/repeated stop scoped to Round 1 (or targeting only Codex lane) must NEVER stop Antigravity Round 2!
  const lateR1Stop = await f.relay.stop(session.id, { expectedTaskIds: [tCodexR1, tAgyR1] });
  assert.equal(lateR1Stop.requested, true);
  assert.equal(f.relay.getSession(session.groupLanes[agyId]).stopState, null, "Round 1 stop must never bleed into Antigravity Round 2");
  const laneOnlyStop = await f.relay.stop(session.id, { targetLaneSessionId: session.groupLanes[codexId], expectedTaskId: tCodexR1 });
  assert.equal(laneOnlyStop.requested, true);
  assert.equal(f.relay.getSession(session.groupLanes[agyId]).stopState, null, "per-lane stop on Codex must never touch Antigravity");

  // 5) Codex finishes stopping and Antigravity Round 2 completes cleanly!
  codexR1Gate.resolve();
  agyR2Gate.resolve();
  await waitUntil(() => !session.busy, 4000);
  assert.equal(f.relay.getTask(tCodexR1).status, "interrupted");
  assert.equal(f.relay.getTask(tAgyR2).status, "completed");
  const r2ParentMsg = session.messages.find((m) => m && m.role === "agent" && m.taskId === tAgyR2);
  assert.equal(r2ParentMsg?.status, "completed");
  assert.match(r2ParentMsg?.text || "", /已收到并完成第二轮处理/);
});

test("stopping Round 1 in a group chat preserves a queued user follow-up on the same lane and resumeTask mirrors immediately", { timeout: 10000 }, async (t) => {
  const r1Gate = deferred();
  const r2Gate = deferred();
  const f = createFixture(t, {
    onTurn: async (rec) => {
      if (rec.idx === 1) {
        await r1Gate.promise;
        return { status: "interrupted", completed: { status: "interrupted" }, text: "", stopReason: "cancelled", turnId: "t1" };
      }
      if (rec.idx === 2) {
        await r2Gate.promise;
        return { status: "completed", completed: { status: "completed" }, text: "插队消息顺利完成", stopReason: "end_turn", turnId: "t2" };
      }
      return { status: "completed", completed: { status: "completed" }, text: "续办完成", stopReason: "end_turn", turnId: "t3" };
    },
  });
  const sp = f.relay.createSpace({
    name: "排队续办群",
    folders: [f.project],
    mode: "free",
    members: [
      { id: "m_agy", name: "Antigravity", role: "前端", engine: "claude", executionMode: "project", brief: "", color: "#0a84ff", shape: "squircle" },
    ],
  }).space;
  const agyId = sp.members[0].id;
  const session = f.relay.createSession({ project: f.project, spaceId: sp.id, engine: "claude", executionMode: "project" });

  // Round 1 starts on Antigravity lane
  const r1 = f.relay.enqueueTask({ sessionId: session.id, memberId: agyId, text: "第一轮慢任务" });
  const t1 = r1.groupTaskIds[0];
  await waitUntil(() => f.calls.length === 1, 4000);

  // User sends a follow-up while Round 1 is still running -> queues on Antigravity lane
  const r2 = f.relay.enqueueTask({ sessionId: session.id, memberId: agyId, text: "紧接着插队发送" });
  const t2 = r2.groupTaskIds[0];
  assert.equal(f.relay.getTask(t2).status, "queued");

  // User clicks Stop on Round 1 -> Round 1 stops, queued user follow-up MUST NOT be cancelled and starts automatically!
  const stopP = f.relay.stop(session.id, { expectedTaskIds: [t1] });
  r1Gate.resolve();
  await stopP;
  await waitUntil(() => f.calls.length === 2, 4000);
  assert.equal(f.relay.getTask(t1).status, "interrupted");
  assert.equal(f.relay.getTask(t2).status, "running", "queued user follow-up must start instead of getting cancelled");
  r2Gate.resolve();
  await waitUntil(() => !session.busy, 4000);
  assert.equal(f.relay.getTask(t2).status, "completed");

  // Resuming the interrupted group-lane task immediately creates a parent streaming placeholder
  const resumed = f.relay.resumeTask(t1);
  const placeholder = session.messages.find((m) => m && m.role === "agent" && m.taskId === resumed.id);
  assert.ok(placeholder, "resumeTask on a group lane must immediately mirror a streaming placeholder onto parent");
  assert.equal(session.busy, true);
  await waitUntil(() => !session.busy, 4000);
  assert.equal(f.relay.getTask(resumed.id).status, "completed");
});

test("group chat supports edit, reorder, and parent-scoped recall on queued lane tasks", { timeout: 10000 }, async (t) => {
  const gate = deferred();
  const f = createFixture(t, {
    onTurn: async (rec) => {
      if (rec.idx === 1) await gate.promise;
      return { status: "completed", text: `reply-${rec.idx}` };
    },
  });
  const created = f.relay.createSpace({
    name: "group-queue",
    mode: "free",
    folders: [f.project],
    members: [
      { name: "Antigravity", engine: "antigravity", executionMode: "project" },
      { name: "Codex", engine: "codex", executionMode: "project" },
    ],
  });
  const sp = created.space;
  const agyId = sp.members[0].id;
  const session = f.relay.createSession({ spaceId: sp.id, project: f.project, engine: "antigravity", executionMode: "project" });

  // Round 1 occupies Antigravity lane
  f.relay.enqueueTask({ sessionId: session.id, memberId: agyId, text: "第一轮长任务" });
  await waitUntil(() => f.calls.length === 1, 4000);

  // Enqueue two queued follow-ups on the busy Antigravity lane
  const q1 = f.relay.enqueueTask({ sessionId: session.id, memberId: agyId, text: "排队消息一" });
  const q2 = f.relay.enqueueTask({ sessionId: session.id, memberId: agyId, text: "排队消息二" });
  assert.equal(f.relay.getTask(q1.id).status, "queued");
  assert.equal(f.relay.getTask(q2.id).status, "queued");

  // Edit q1 -> updates both lane task and parent user message
  const edited = f.relay.editQueuedTask(q1.id, { text: "排队消息一（已改）" });
  assert.equal(edited.input.text, "排队消息一（已改）");
  const parentUser = session.messages.find((m) => m && m.role === "user" && m.taskId === q1.id);
  assert.equal(parentUser.text, "排队消息一（已改）");

  // Reorder from group parent session ID
  const reordered = f.relay.reorderSessionQueue(session.id, { order: [q2.id, q1.id] });
  assert.deepEqual(reordered.tasks.map((x) => x.id), [q2.id, q1.id]);

  // Recall q2 back into group parent composer draft
  const recalled = f.relay.recallQueuedTask(q2.id, { sessionId: session.id, draftText: "" });
  assert.equal(recalled.task.status, "cancelled");
  assert.equal(recalled.draft.sessionId, session.id);
  assert.equal(recalled.draft.text, "排队消息二");
  assert.equal(session.draft, "排队消息二");

  gate.resolve();
  await waitUntil(() => !session.busy, 4000);
  assert.equal(f.relay.getTask(q1.id).status, "completed");
});


function addressedFixture(t, options) {
  const f = createFixture(t, options);
  const { relay, project } = f;
  const space = relay.createSpace({ mode: "mention", name: "分段投递", folders: [project], members: [
    { name: "Codex", engine: "codex", executionMode: "project", brief: "编写代码" },
    { name: "Antigravity", engine: "antigravity", executionMode: "full", brief: "检查体验" },
  ] }).space;
  const [a, b] = space.members;
  const parent = relay.createSession({ project, spaceId: space.id, engine: a.engine, memberId: a.id });
  const body = (text, clientRequestId) => {
    const plan = require("../../v05/js/group-address").plan(space, text, a.id);
    return { text, sessionId: parent.id, clientRequestId, memberId: plan.members[0].id, clearDraft: true,
      groupDefaultMemberId: a.id, groupMembers: plan.addresses };
  };
  return { ...f, space, a, b, parent, body };
}

test("a later blocked recipient rejects the entire draft before publication, then retry enqueues once", async t => {
  const { relay, a, b, parent, body, calls } = addressedFixture(t);
  relay.enqueueTask(body("@Antigravity 先启动", "first"));
  await waitUntil(() => calls.length === 1 && !parent.busy, 4000);
  const lane = relay.getSession(parent.groupLanes[b.id]);
  const draft = "编写服务\n@反重力 评审页面";
  const request = body(draft, "retry");
  parent.draft = draft;
  const count = parent.messages.length;
  const existing = Object.keys(relay.store.state.tasks);
  lane.steerDelivery = { state: "unknown" };
  assert.throws(() => relay.enqueueTask(request), /引导/);
  assert.equal(parent.draft, draft);
  assert.equal(parent.messages.length, count);
  assert.deepEqual(Object.keys(relay.store.state.tasks), existing);
  delete lane.steerDelivery;
  const accepted = relay.enqueueTask(request);
  assert.equal(relay.enqueueTask(request).id, accepted.id);
  await waitUntil(() => calls.length >= 3 && !parent.busy, 4000);
  assert.equal(calls.length, 3);
  assert.deepEqual(accepted.groupTaskIds.map(id => relay.getTask(id).memberId), [a.id, b.id]);
  assert.equal(parent.messages.filter(m => m.text === draft).length, 1);
  assert.equal(parent.memberId, a.id);
  assert.equal(parent.groupTargetMode, "single");
});

test("an addressed image keeps the member brief out of routing and each task receives only its own part", async t => {
  const { relay, parent, a, b, body, calls } = addressedFixture(t);
  const text = "先实现列表 @Antigravity 检查动画 @Codex 再写测试";
  const image = relay.addAttachment(parent.id, { name: "ui.png", mime: "image/png",
    data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==" });
  const prepared = await relay.prepareImageInput(parent.id, { ...body(text, "image"), attachments: [image.id] });
  const result = relay.enqueueTask(prepared);
  assert.equal(result.groupTaskIds.length, 2);
  const [left, right] = result.groupTaskIds.map(id => relay.getTask(id));
  assert.equal(left.memberId, a.id);
  assert.equal(right.memberId, b.id);
  assert.match(left.input.text, /先实现列表\n\n再写测试$/);
  assert.equal(right.input.text, "检查动画");
  for (const task of [left, right]) assert.equal(task.input.attachments.length, 1);
  await waitUntil(() => !parent.busy && calls.length >= 2, 4000);
  assert.equal(calls.length, 2);
  assert.doesNotMatch(calls.find(c => c.engine !== "codex").text, /先实现列表|再写测试/);
  assert.doesNotMatch(calls.find(c => c.engine === "codex").text, /检查动画/);
  assert.deepEqual(parent.messages.filter(m => m.role === "user").map(m => m.text), [text]);
});

test("a split queue edit preserves the public @ and recall only restores its addressed part", async t => {
  const { relay, parent, body } = addressedFixture(t);
  const text = "实现清单 @反重力 审查交互";
  const { groupTaskIds: [first, second] } = relay.enqueueTask(body(text, "edit"));
  relay.editQueuedTask(second, { text: "复查交互" });
  assert.equal(parent.messages.find(m => m.role === "user").text, text);
  for (const draftText of ["@Codex", "/swarm 设计", "示例\n~~~js"]) {
    assert.throws(() => relay.recallQueuedTask(second, { sessionId: parent.id, draftText }), /无法安全合并/);
    assert.equal(relay.getTask(second).status, "queued");
  }
  const withdrawn = relay.recallQueuedTask(second, { sessionId: parent.id, draftText: "继续修正" });
  assert.equal(withdrawn.draft.text, "@Antigravity 复查交互");
  assert.equal(parent.draft, "继续修正\n@Antigravity 复查交互");
  const other = relay.recallQueuedTask(first, { sessionId: parent.id, draftText: "" });
  assert.equal(other.draft.text, "@Codex 实现清单", "a member brief must not become user text");
  await waitUntil(() => !parent.busy, 4000);
});

test("a failed group save publishes no partial tasks, receipts, draft changes or cloned attachments", async t => {
  const { relay, parent, body, calls } = addressedFixture(t);
  relay.enqueueTask(body("首次任务 @反重力 检查", "seed"));
  await waitUntil(() => calls.length === 2 && !parent.busy, 4000);
  const file = relay.addAttachment(parent.id, { name: "text.txt", mime: "text/plain", data: Buffer.from("fixture") });
  const request = { ...body("第二次 @反重力 复查", "save-error"), attachments: [file.id] };
  parent.draft = request.text;
  const existing = Object.keys(relay.store.state.tasks);
  const fileIds = Object.keys(relay.files.index);
  const initial = JSON.stringify(parent);
  const save = relay.saveNow;
  relay.saveNow = () => { throw new Error("synthetic-save-error"); };
  try {
    assert.throws(() => relay.enqueueTask(request), /synthetic-save-error/);
    assert.equal(JSON.stringify(parent), initial);
    assert.deepEqual(Object.keys(relay.store.state.tasks), existing);
    assert.deepEqual(Object.keys(relay.files.index), fileIds);
  } finally { relay.saveNow = save; }
  relay.enqueueTask(request);
  await waitUntil(() => calls.length >= 4 && !parent.busy, 4000);
  assert.equal(calls.length, 4);
});

test("a legacy direct owner keeps its thread and FIFO when another named member starts and when both receive a broadcast", { timeout: 12000 }, async t => {
  const oldTurn = deferred(), broadcastB = deferred();
  const codexThreads = [];
  const f = createFixture(t, { onTurn: async (rec, req) => {
    if (rec.engine === "codex") codexThreads.push(req.threadId);
    if (rec.idx === 1) await oldTurn.promise;
    if (rec.engine !== "codex" && rec.text.endsWith("mixed broadcast")) await broadcastB.promise;
    return { status: "completed", completed: { status: "completed" }, text: "reply " + rec.idx, turnId: "t-" + rec.idx };
  } });
  const members = ["codex", "claude"].map(engine => ({ name: engine, engine, executionMode: "project" }));
  const space = f.relay.createSpace({ name: "pre-lane mention thread", mode: "mention", folders: [f.project], members }).space;
  const [a, b] = space.members;
  const parent = f.relay.createSession({ spaceId: space.id, project: f.project, engine: a.engine, memberId: a.id });
  const send = (text, payload) => f.relay.enqueueTask({ sessionId: parent.id, text, ...payload });
  try {
    // Old named sends used this physical parent-session scheduler directly.
    const direct = f.relay._backendServices.scheduler.enqueue({ sessionId: parent.id, memberId: a.id, text: "legacy direct" });
    await waitUntil(() => f.calls.length === 1, 4000);
    const nativeId = parent.nativeId;
    assert.ok(nativeId);
    const other = send("other member", { memberId: b.id });
    await waitUntil(() => f.relay.getTask(other.id).status === "completed", 4000);
    assert.equal(parent.busy, true, "finishing B must not clear the old active A job");
    assert.equal(parent.groupParentMemberId, a.id);
    assert.equal(parent.memberId, b.id);
    assert.notEqual(other.laneSessionId, parent.id);
    const implicit = send("continue with selected B", {});
    assert.equal(f.relay.getTask(implicit.id).sessionId, other.laneSessionId);
    await waitUntil(() => f.relay.getTask(implicit.id).status === "completed", 4000);
    const same = send("original owner", { memberId: a.id });
    assert.equal(f.relay.getTask(same.id).sessionId, parent.id);
    assert.equal(f.relay.getTask(same.id).status, "queued");
    assert.equal(f.relay.getTask(direct.id).status, "running");
    oldTurn.resolve();
    await waitUntil(() => f.relay.getTask(same.id).status === "completed", 4000);
    const both = send("mixed broadcast", { groupMembers: [b.id, a.id] });
    const tasks = both.groupTaskIds.map(id => f.relay.getTask(id));
    const aTask = tasks.find(t => t.memberId === a.id);
    const bTask = tasks.find(t => t.memberId === b.id);
    assert.equal(aTask.sessionId, parent.id);
    assert.equal(bTask.sessionId, other.laneSessionId);
    await waitUntil(() => f.relay.getTask(aTask.id).status === "completed" && f.relay.getTask(bTask.id).status === "running", 4000);
    assert.equal(parent.busy, true, "finishing A must not clear an active child");
    broadcastB.resolve();
    await waitUntil(() => !parent.busy, 4000);
    assert.deepEqual(codexThreads, [nativeId, nativeId, nativeId]);
    assert.equal(parent.groupLanes[a.id], undefined);
    for (const goal of ["original owner", "mixed broadcast"]) {
      assert.equal(parent.messages.filter(m => m.role === "user" && m.text === goal).length, 1);
    }
    const saved = JSON.parse(JSON.stringify(f.relay.store.state));
    delete saved.sessions[parent.id].groupParentMemberId;
    saved.sessions[parent.id].memberId = b.id;
    const restored = createFixture(t, { savedState: saved }).relay.getSession(parent.id);
    assert.equal(restored.groupParentMemberId, a.id, "upgrade must attribute the parent to the direct receipt, even if B is selected");
    assert.equal(restored.nativeId, nativeId);
  } finally { oldTurn.resolve(); broadcastB.resolve(); }
});

for (const mode of ["mention", "free"]) test(`an idle named member runs while another is working in ${mode} chat`, { timeout: 10000 }, async t => {
  const gate = deferred();
  const f = createFixture(t, { onTurn: async rec => {
    if (rec.idx === 1) await gate.promise;
    return { status: "completed", completed: { status: "completed" }, text: rec.engine + " done", turnId: "turn-" + rec.idx };
  } });
  const members = ["codex", "claude"].map(engine => ({ name: engine, role: "成员", engine, executionMode: "project" }));
  const space = f.relay.createSpace({ name: "点名并发", mode, folders: [f.project], members }).space;
  const [a, b] = space.members;
  const session = f.relay.createSession({ spaceId: space.id, project: f.project, engine: a.engine, memberId: a.id });
  const submit = (member, text, extra) => f.relay.enqueueTask({
    sessionId: session.id, memberId: member.id, engine: member.engine, text, allowAutoMention: false, ...extra,
  });
  try {
    const first = submit(a, "task A");
    await waitUntil(() => f.calls.length === 1, 4000);
    const nextA = submit(a, "follow up A");
    const nextB = submit(b, "task B", { groupMembers: [b.id] });
    await waitUntil(() => f.relay.getTask(nextB.id).status === "completed", 4000);
    assert.equal(f.relay.getTask(first.id).status, "running");
    assert.equal(f.relay.getTask(nextA.id).status, "queued");
    assert.match(f.calls[1].text, /task B/);
    assert.equal(f.relay.getTask(nextB.id).memberId, b.id);
    assert.notEqual(f.relay.getTask(first.id).sessionId, f.relay.getTask(nextB.id).sessionId);
    gate.resolve();
    await waitUntil(() => f.relay.getTask(nextA.id).status === "completed", 4000);
    assert.equal(f.calls.length, 3);
    assert.match(f.calls[2].text, /follow up A/);
  } finally { gate.resolve(); }
});

test("direct single-member sends persist latest memberId, skip group collaboration wall, and do not auto-wake teammates", { timeout: 10000 }, async (t) => {
  const f = createFixture(t, {
    onTurn: async (rec) => ({
      status: "completed",
      completed: { status: "completed" },
      text: `${rec.engine} done (mention @Antigravity @Codex)`,
      turnId: `t-${rec.idx}`,
    }),
  });
  const sp = f.relay.createSpace({
    name: "单聊切换测试群",
    mode: "free",
    folders: [f.project],
    members: [
      { id: "m_codex", name: "Codex", role: "后端", engine: "codex", executionMode: "project", brief: "", color: "#ff375f", shape: "circle" },
      { id: "m_agy", name: "Antigravity", role: "前端", engine: "antigravity", executionMode: "project", brief: "", color: "#0a84ff", shape: "squircle" },
    ],
  }).space;
  const codexId = sp.members[0].id;
  const agyId = sp.members[1].id;
  const session = f.relay.createSession({ spaceId: sp.id, project: f.project, engine: "antigravity", memberId: agyId, executionMode: "project" });

  // Switch explicitly to Codex with allowAutoMention: false (single-member chat from avatar bar)
  f.relay.enqueueTask({ sessionId: session.id, memberId: codexId, text: "请 Codex 单独看接口", allowAutoMention: false });
  await waitUntil(() => f.calls.length === 1 && !session.busy, 4000);

  assert.equal(f.calls.length, 1, "must NOT auto-wake @Antigravity when allowAutoMention is false");
  assert.equal(f.calls[0].engine, "codex");
  assert.doesNotMatch(f.calls[0].text, /【团队群聊协作/, "direct single-member chat must not dump group collaboration prompt");
  assert.equal(session.memberId, codexId);
  assert.equal(session.groupTargetMode, "single");

  // Broadcast switches groupTargetMode back to all
  f.relay.enqueueTask({ sessionId: session.id, text: "全体一起看", groupBroadcast: true });
  await waitUntil(() => f.calls.length >= 3 && !session.busy, 4000);
  assert.equal(session.groupTargetMode, "all");
});

const v24Review = "[送审材料](reports/v24.md)\n\n**@反重力（Antigravity 审美总监）请复审 V24，重点检查骑兵密集交战时的遮挡、建筑细节、HUD 质感及性能原始记录。** 当前没有直接调用反重力的接口，送审材料已就绪，尚未获得其签收。";

function reviewFixture(t, onTurn, mode = "mention", options = {}) {
  const f = createFixture(t, { transport: "native-acp", ...options, onTurn });
  const members = [{ name: "Codex", engine: "codex" }, { name: "Antigravity", role: "审美总监", engine: "antigravity", executionMode: "full" }];
  const space = f.relay.createSpace({ name: "V24", mode, folders: [f.project], members }).space;
  const [writer, reviewer] = space.members;
  const parent = f.relay.createSession({ spaceId: space.id, project: f.project, engine: writer.engine, memberId: writer.id });
  const send = (member = writer) => f.relay.enqueueTask({ sessionId: parent.id, memberId: member.id, text: "完成后请交给队友复审", allowAutoMention: false });
  const transfers = () => parent.messages.filter(m => m.kind === "group_turn" && m.groupTurn?.kind === "handoff");
  return { ...f, writer, reviewer, parent, send, transfers };
}

function turnResult(rec, text, status = "completed") {
  return { status, completed: { status }, text, turnId: "turn-" + rec.idx, answer: { selection: "final_answer" } };
}

function acpGroupWire(relay, first) {
  const job = relay.getJob(first.laneSessionId);
  const wire = (update, scope = {}) => relay._onAdapterEvent(first.laneSessionId, {
    type: "notification", method: "session/update", params: { sessionId: job.nativeId, update, ...scope },
  }, job.adapter, job.engine);
  const say = (text, kind = "agent_message_chunk", scope) => wire({ sessionUpdate: kind, content: { type: "text", text } }, scope);
  return { job, wire, say };
}

test("an individually addressed Swarm keeps the explicit handoff format on a warm or cold group prompt", () => {
  const members = [{ id: "a", name: "A" }, { id: "b", name: "B" }];
  const space = { name: "Test", mode: "mention", members };
  const turn = { roundId: "round", kind: "initial", allowAutoMention: false };
  for (const compact of [false, true]) {
    const prompt = buildGroupChatPrompt(space, members[0], turn, { messages: [] }, {}, [], { compact, swarm: true });
    assert.match(prompt, /把完整任务写在同一行，以句号结尾，随后空一行/);
  }
  assert.equal(buildGroupChatPrompt(space, members[0], turn, { messages: [] }, {}, [], { compact: true }), "");
});

test("an Antigravity handoff can start Codex while its own Swarm is still running, once per recipient", { timeout: 12000 }, async t => {
  const gate = deferred();
  const { relay, calls, reviewer, writer, transfers, parent } = reviewFixture(t, rec =>
    rec.idx === 1 ? gate.promise : turnResult(rec, "后端已处理"), "mention", { swarm: true });
  const request = { sessionId: parent.id, memberId: reviewer.id, engine: reviewer.engine,
    text: "/swarm 扩展附件上传格式", allowAutoMention: false };
  const first = relay.enqueueTask(request);
  const preface = "## 后端通用附件格式扩展交接\n\n以下后端部分交给 Codex 并行扩展：\n\n";
  const instruction = "@Codex 请接手 扩展后端附件存储与投递支持 PDF、Office、音视频及压缩包。" +
    "1) 在 `app/lib/attachments.js` 中保留模型原生视觉 `kind: image`，" +
    "对 GBK CSV 文件改为按文件投递。2) 同步升级 HTTP 限制。" +
    "3) 请核实 `buildCodexInput`、`buildGrokPrompt`、`buildPiPrompt` 传递路径并增加回归测试。";
  try {
    await waitUntil(() => calls.length === 1, 4000);
    const { wire, say, job } = acpGroupWire(relay, first);
    assert.equal(job.protocol, "acp");
    assert.equal(job.adapter.antigravityTransport, "native-acp");
    assert.ok(!job.nativeCommand);
    assert.ok(calls[0].text.startsWith(request.text));
    assert.match(calls[0].text, /把完整任务写在同一行/);
    say(preface + "**@Co");
    say("dex** 请接手 扩展后端附件存储与投递支持 PDF、Office、音视频及压缩包。");
    wire({ sessionUpdate: "tool_call_update", toolCallId: "parallel", status: "completed" });
    assert.equal(transfers().length, 0, "a delta and an unrelated tool update do not close an assignment");
    say(instruction.slice(instruction.indexOf("1)")) + "\r\n");
    assert.equal(transfers().length, 0, "a single line break can still introduce a checklist");
    say("\r\n下一段尚未完成的文字");
    assert.equal(transfers().length, 1, "a complete explicit assignment must not wait for the full Swarm");
    const follow = relay.getTask(transfers()[0].taskId);
    assert.equal(follow.memberId, writer.id);
    assert.ok(follow.input.text.includes(instruction));
    assert.doesNotMatch(follow.input.groupContext, /下一段尚未完成/);
    assert.match(follow.input.groupContext, /后端通用附件格式扩展交接/);
    await waitUntil(() => calls.length === 2, 4000);
    assert.equal(relay.getTask(first.id).status, "running");
    assert.equal(calls[1].engine, "codex");
    say("\n\n@GPT 请接手 请重复检查。\n\n");
    wire({ sessionUpdate: "tool_call", toolCallId: "swarm-call", title: "Run swarm", status: "in_progress" });
    gate.resolve(turnResult({ idx: 1 }, preface + instruction));
    await waitUntil(() => !parent.busy && parent.groupChat.status === "completed", 5000);
    assert.equal(transfers().length, 1);
    assert.equal(parent.groupChat.dispatchedCount, 2);
    assert.equal(calls.length, 2);
  } finally { gate.resolve(turnResult({ idx: 1 }, "结束")); }
});

for (const boundary of ["agent_message", "tool_call"]) test("scoped ACP " + boundary + " closes a public task while the recipient is busy", async t => {
  const firstGate = deferred(), otherGate = deferred();
  const f = reviewFixture(t, rec => rec.idx === 1 ? firstGate.promise : rec.idx === 2 ? otherGate.promise : turnResult(rec, "完成"));
  const first = f.send(f.reviewer);
  try {
    await waitUntil(() => f.calls.length === 1, 4000);
    const other = f.send(f.writer);
    await waitUntil(() => f.calls.length === 2, 4000);
    const { wire, say } = acpGroupWire(f.relay, first);
    const task = "@Codex 请接手 支持 PDF 附件";
    if (boundary === "agent_message") say(task, boundary);
    else {
      say(task);
      assert.equal(f.transfers().length, 0);
      wire({ sessionUpdate: "tool_call", toolCallId: "after-public", title: "Run swarm", status: "pending" });
    }
    assert.equal(f.transfers().length, 1);
    const follow = f.relay.getTask(f.transfers()[0].taskId);
    assert.equal(follow.sessionId, other.laneSessionId);
    assert.equal(follow.status, "queued");
    firstGate.resolve(turnResult({ idx: 1 }, task));
    otherGate.resolve(turnResult({ idx: 2 }, "之前的任务完成"));
    await waitUntil(() => !f.parent.busy && f.relay.getTask(follow.id).status === "completed", 4000);
    assert.equal(f.transfers().length, 1);
    assert.equal(f.calls.length, 3);
  } finally { firstGate.resolve(turnResult({ idx: 1 }, "")); otherGate.resolve(turnResult({ idx: 2 }, "")); }
});

test("an ACP handoff can return to the same still-running sender without replay or starvation", async t => {
  const gate = deferred();
  const f = reviewFixture(t, rec => rec.idx === 1 ? gate.promise :
    turnResult(rec, rec.idx === 2 ? "@Antigravity 请接手 前端联调。" : "联调完成"));
  const first = f.send(f.reviewer);
  try {
    await waitUntil(() => f.calls.length === 1, 4000);
    const { say } = acpGroupWire(f.relay, first);
    const request = "@Codex 请接手 完成上传接口。\n\n";
    say(request);
    await waitUntil(() => f.transfers().length === 2, 4000);
    const returned = f.relay.getTask(f.transfers()[1].taskId);
    assert.equal(returned.memberId, f.reviewer.id);
    assert.equal(returned.sessionId, first.laneSessionId);
    assert.equal(returned.status, "queued");
    gate.resolve(turnResult({ idx: 1 }, request));
    await waitUntil(() => !f.parent.busy && f.relay.getTask(returned.id).status === "completed", 4000);
    assert.equal(f.transfers().length, 2);
    assert.equal(f.calls.length, 3);
    assert.deepEqual([first.id, ...f.transfers().map(m => m.taskId)].map(id => f.relay.getTask(id).engine),
      ["antigravity", "codex", "antigravity"]);
  } finally { gate.resolve(turnResult({ idx: 1 }, "")); }
});

test("a scoped ACP instruction without a paragraph boundary waits for the successful final", async t => {
  const gate = deferred();
  const f = reviewFixture(t, rec => rec.idx === 1 ? gate.promise : turnResult(rec, "完成"));
  const first = f.send(f.reviewer);
  try {
    await waitUntil(() => f.calls.length === 1, 4000);
    const { say } = acpGroupWire(f.relay, first);
    const request = "@Codex 请接手 完成上传接口。";
    say(request);
    assert.equal(f.transfers().length, 0);
    gate.resolve(turnResult({ idx: 1 }, request));
    await waitUntil(() => !f.parent.busy && f.calls.length === 2, 4000);
    assert.equal(f.transfers().length, 1);
    assert.equal(f.calls[1].engine, "codex");
  } finally { gate.resolve(turnResult({ idx: 1 }, "")); }
});

test("Antigravity progress never promotes tool output, quoted examples, partial tasks or another attempt into an early handoff", async t => {
  const gate = deferred();
  const f = reviewFixture(t, rec => rec.idx === 1 ? gate.promise : turnResult(rec, "完成"));
  const first = f.send(f.reviewer);
  try {
    await waitUntil(() => f.calls.length === 1, 4000);
    const { say, wire } = acpGroupWire(f.relay, first);
    const task = "@Codex 请接手 扩展附件。\n\n";
    say(task, "agent_message_chunk", { sessionId: "other-session" });
    say(task, "agent_message", { attemptId: "other-attempt" });
    say(task, "agent_thought_chunk");
    wire({ sessionUpdate: "tool_call", toolCallId: "first", title: task, rawInput: { text: task } });
    say("```\n");
    say(task);
    say("```\n\n> " + task + "示例：\n" + task + "仅提及 @Codex 处理代码。\n\n");
    say("@Codex 请不要接手。\n\n@Codex 请接手：\n\n");
    say("1) 第一项仍在输出。\n\n");
    say("@Codex 请接手 还没写完\n\n");
    say("仅提及 @Codex");
    wire({ sessionUpdate: "tool_call", toolCallId: "later", title: "Run swarm" });
    assert.equal(f.transfers().length, 0);
    gate.resolve(turnResult({ idx: 1 }, "", "interrupted"));
    await waitUntil(() => !f.parent.busy, 4000);
    assert.equal(f.transfers().length, 0);
  } finally { gate.resolve(turnResult({ idx: 1 }, "")); }
});

for (const marker of ["user_message_chunk", "load", "unscoped", "nontext", "foreign-turn", "example"]) test("Antigravity ACP replay guard also covers the final handoff: " + marker, async t => {
  const gate = deferred();
  const f = reviewFixture(t, rec => rec.idx === 1 ? gate.promise : turnResult(rec, "完成"));
  const first = f.send(f.reviewer);
  try {
    await waitUntil(() => f.calls.length === 1, 4000);
    const { say, job, wire } = acpGroupWire(f.relay, first);
    const stale = (marker === "example" ? "示例：\n\n" : "") + "@Codex 请接手 复核接口。";
    if (marker === "load") {
      job.adapter._lastLoadMethod = "session/load";
      job.acpPriorReplay.replies.push(stale);
    }
    if (marker === "user_message_chunk") say("先前的请求", marker);
    if (marker === "nontext") wire({ sessionUpdate: "agent_message_chunk", content: { type: "resource", text: "@Cod" } });
    else say(stale.slice(0, 4), "agent_message_chunk",
      marker === "unscoped" ? { sessionId: null } : marker === "foreign-turn" ? { turnId: "unrelated-turn" } : {});
    say(stale.slice(4) + "\n\n");
    assert.equal(f.transfers().length, 0);
    gate.resolve(turnResult({ idx: 1 }, stale));
    await waitUntil(() => !f.parent.busy, 4000);
    assert.equal(f.transfers().length, 0);
    assert.equal(f.calls.length, 1);
  } finally { gate.resolve(turnResult({ idx: 1 }, "")); }
});

for (const stage of [true, false]) test("a repeated ACP introduction and old request do not swallow a fresh " + (stage ? "stage" : "final"), async t => {
  const gate = deferred();
  const f = reviewFixture(t, rec => rec.idx === 1 ? gate.promise : turnResult(rec, "完成"));
  const first = f.send(f.reviewer);
  try {
    await waitUntil(() => f.calls.length === 1, 4000);
    const { say, job } = acpGroupWire(f.relay, first);
    const intro = "我会同步 @Codex。";
    const old = "@Codex 请接手 复核旧接口。";
    const task = "@Codex 请接手 核实刚上传的合同。";
    job.adapter._lastLoadMethod = "session/load";
    job.acpPriorReplay.replies.push(intro, old);
    say(intro + "\n\n");
    say(old + "\n\n");
    assert.equal(f.transfers().length, 0);
    say(task + (stage ? "\n\n" : ""));
    assert.equal(f.transfers().length, stage ? 1 : 0);
    gate.resolve(turnResult({ idx: 1 }, [intro, old, task].join("\n\n")));
    await waitUntil(() => !f.parent.busy, 4000);
    assert.equal(f.transfers().length, 1);
    assert.ok(f.relay.getTask(f.transfers()[0].taskId).input.text.endsWith(task));
  } finally { gate.resolve(turnResult({ idx: 1 }, "")); }
});

for (const transport of ["external-acp", "legacy-shim"]) test(transport + " keeps final-only handoffs", async t => {
  const gate = deferred();
  const f = reviewFixture(t, rec => rec.idx === 1 ? gate.promise : turnResult(rec, "完成"), "mention", { transport });
  const first = f.send(f.reviewer);
  try {
    await waitUntil(() => f.calls.length === 1, 4000);
    const { say, job } = acpGroupWire(f.relay, first);
    assert.equal(job.adapter.antigravityTransport, transport);
    const task = "@Codex 请接手 复核附件。";
    say(task + "\n\n");
    assert.equal(f.transfers().length, 0);
    gate.resolve(turnResult({ idx: 1 }, task));
    await waitUntil(() => !f.parent.busy, 4000);
    assert.equal(f.transfers().length, 1);
  } finally { gate.resolve(turnResult({ idx: 1 }, "")); }
});

for (const scoped of [true, false]) test("late terminal confirmation checks ACP handoff scope: " + scoped, async t => {
  const gate = deferred();
  const f = reviewFixture(t, rec => rec.idx === 1 ? gate.promise : turnResult(rec, "完成"));
  const first = f.send(f.reviewer);
  await waitUntil(() => f.calls.length === 1, 4000);
  const { say, job } = acpGroupWire(f.relay, first);
  gate.reject(Object.assign(new Error("session/prompt 超时"), { code: "REQUEST_TIMEOUT", errorInfo: { category: "timeout", executionEnded: null } }));
  await waitUntil(() => job.awaitingConfirmation && !job.finalizing, 4000);
  say("@Codex 请接手 复核附件。\n\n", "agent_message_chunk", scoped ? {} : { sessionId: null });
  assert.equal(f.transfers().length, 0);
  f.relay._onAdapterEvent(first.laneSessionId, {
    type: "native_terminal", params: { sessionId: job.nativeId, attemptId: job.agentMsgId },
    outcome: { stopReason: "end_turn", executionEnded: true },
  }, job.adapter, job.engine);
  await waitUntil(() => !f.parent.busy, 4000);
  assert.equal(f.transfers().length, scoped ? 1 : 0);
});

async function stoppedHandoff(t, queued) {
  const f = reviewFixture(t, () => new Promise(() => {}));
  const busy = queued && f.send(f.writer);
  const sender = f.send(f.reviewer);
  await waitUntil(() => f.calls.length === (queued ? 2 : 1), 5000);
  acpGroupWire(f.relay, sender).say("@Codex 请接手 复核附件传输。\n\n");
  const receiverId = f.transfers()[0].taskId;
  await waitUntil(() => f.calls.length === 2, 5000);
  assert.equal(f.relay.getTask(receiverId).status, queued ? "queued" : "running");
  const ids = f.relay.stageTaskRestart();
  assert.ok(ids.includes(receiverId) && ids.includes(sender.id));
  await f.relay.close();
  const savedState = JSON.parse(fs.readFileSync(path.join(f.relay.store.dataDir, "state.json"), "utf8"));
  return { ...f, busy, sender, receiverId, savedState };
}

for (const queued of [false, true]) test("checked restart preserves a " + (queued ? "queued" : "running") + " handoff exactly once", { timeout: 15000 }, async t => {
  const f = await stoppedHandoff(t, queued);
  const { relay, calls } = createFixture(t, {
    savedState: f.savedState, transport: "native-acp",
    onTurn: rec => turnResult(rec, rec.engine === "antigravity" ? "@Codex 请接手 复核附件传输。" : "已完成"),
  });
  relay.activatePersistence();
  await relay.restartRecoveryReady;
  const next = id => {
    const task = relay.getTask(id);
    assert.ok(task.resumedBy, task.restartBlockedReason || "no continuation");
    return relay.getTask(task.resumedBy);
  };
  const parent = relay.getSession(f.parent.id);
  const sender = next(f.sender.id), receiver = next(f.receiverId);
  if (queued) {
    next(f.busy.id);
    assert.equal(parent.messages.filter(m => m.taskId === f.receiverId).length, 0, "unstarted attempts do not leave ghost receipts");
  }
  assert.equal(receiver.memberId, f.writer.id);
  assert.equal(receiver.groupTurn.kind, "handoff");
  assert.equal(receiver.groupTurn.sourceTaskId, f.sender.id);
  assert.equal(receiver.groupTurn.targetMemberId, f.writer.id);
  assert.equal(receiver.input.executionMode, relay.getTask(f.receiverId).input.executionMode);
  assert.equal(relay.resumeTask(f.receiverId).id, receiver.id, "a simultaneous manual click returns the same child");
  await waitUntil(() => !parent.busy && relay.getTask(sender.id).status === "completed" && relay.getTask(receiver.id).status === "completed", 5000);
  assert.equal(parent.messages.filter(m => m.kind === "group_turn" && m.taskId === receiver.id).length, 1);
  assert.equal(parent.messages.filter(m => m.role === "agent" && m.taskId === receiver.id).length, 1);
  assert.equal(parent.messages.filter(m => m.groupTurn?.sourceTaskId === sender.id).length, 0, "the repeated final instruction cannot enqueue again");
  const received = calls.filter(c => c.engine === "codex");
  assert.equal(received.length, queued ? 2 : 1);
  assert.match(received.at(-1).text, queued ? /复核附件传输/ : /从中断处继续/);
});

test("two checked restarts retain the first accepted recipient even after new rounds replace the original", { timeout: 20000 }, async t => {
  const f = await stoppedHandoff(t, true);
  // Previous versions froze space on the lane, omitting it from input.
  for (const task of Object.values(f.savedState.tasks)) delete task.input.spaceId;
  const mid = createFixture(t, { savedState: f.savedState, transport: "native-acp", onTurn: () => new Promise(() => {}) });
  mid.relay.activatePersistence();
  await mid.relay.restartRecoveryReady;
  const secondId = mid.relay.getTask(f.receiverId).resumedBy;
  assert.ok(secondId);
  await waitUntil(() => mid.calls.length === 2, 5000);
  assert.equal(mid.relay.getTask(secondId).status, "queued");
  assert.ok(mid.relay.stageTaskRestart().includes(secondId));
  await mid.relay.close();
  const savedState = JSON.parse(fs.readFileSync(path.join(mid.relay.store.dataDir, "state.json"), "utf8"));
  const { relay, calls } = createFixture(t, { savedState, transport: "native-acp",
    onTurn: rec => turnResult(rec, rec.engine === "antigravity" ? "@Codex 请接手 复核附件传输。" : "完成") });
  relay.activatePersistence();
  await relay.restartRecoveryReady;
  const thirdId = relay.getTask(secondId).resumedBy;
  assert.ok(thirdId);
  const parent = relay.getSession(f.parent.id);
  await waitUntil(() => !parent.busy && relay.getTask(thirdId).status === "completed", 5000);
  const receipts = parent.messages.filter(m => m.kind === "group_turn");
  assert.deepEqual(receipts.map(m => m.taskId), [thirdId]);
  assert.equal(receipts[0].groupTurn.sourceTaskId, f.sender.id);
  assert.equal(calls.length, 3);
  assert.match(calls.at(-1).text, /复核附件传输/);
});

test("checked restart cannot reset the automatic handoff budget", { timeout: 15000 }, async t => {
  const f = await stoppedHandoff(t, false);
  f.savedState.spaces[f.parent.spaceId].freeMaxTurns = 2;
  const { relay, calls } = createFixture(t, { savedState: f.savedState, transport: "native-acp",
    onTurn: rec => turnResult(rec, rec.engine === "codex" ? "@Antigravity 请接手 重新验收。" : "已完成") });
  relay.activatePersistence();
  await relay.restartRecoveryReady;
  const parent = relay.getSession(f.parent.id);
  await waitUntil(() => !parent.busy, 5000);
  assert.equal(calls.length, 2);
  assert.ok(parent.messages.some(m => m.kind === "group_notice" && m.text.includes("上限")));
});

test("checked restart does not run the old handoff when its recipient's permission changed", { timeout: 15000 }, async t => {
  const f = await stoppedHandoff(t, false);
  const space = f.savedState.spaces[f.parent.spaceId];
  space.members.find(m => m.id === f.writer.id).executionMode = "full";
  const { relay, calls } = createFixture(t, { savedState: f.savedState, transport: "native-acp" });
  relay.activatePersistence();
  await relay.restartRecoveryReady;
  const task = relay.getTask(f.receiverId);
  assert.ok(!task.resumedBy);
  assert.equal(task.restartBlockedReason, "RESTART_PERMISSION_CHANGED");
  await waitUntil(() => !relay.getSession(f.parent.id).busy, 5000);
  assert.ok(!calls.some(c => c.engine === "codex"));
});

test("checked restart refuses a handoff whose parent receipt no longer matches", { timeout: 15000 }, async t => {
  const f = await stoppedHandoff(t, true);
  const notice = f.savedState.sessions[f.parent.id].messages.find(m => m.kind === "group_turn" && m.taskId === f.receiverId);
  notice.groupTurn.targetMemberId = f.reviewer.id;
  const { relay, calls } = createFixture(t, { savedState: f.savedState, transport: "native-acp",
    onTurn: rec => turnResult(rec, rec.engine === "antigravity" ? "@Codex 请接手 复核附件传输。" : "已完成") });
  relay.activatePersistence();
  await relay.restartRecoveryReady;
  const task = relay.getTask(f.receiverId);
  assert.ok(!task.resumedBy);
  assert.equal(task.restartBlockedReason, "RESTART_GROUP_CHANGED");
  await waitUntil(() => !relay.getSession(f.parent.id).busy, 5000);
  assert.equal(calls.filter(c => c.engine === "codex").length, 1, "only the unrelated head of the queue ran");
});

test("checked restart verifies the direct parent's resumed trigger against its user message", { timeout: 15000 }, async t => {
  const f = reviewFixture(t, rec => {
    if (rec.idx === 1) return turnResult(rec, "准备");
    if (rec.idx === 2) return turnResult(rec, "", "interrupted");
    if (rec.idx === 3) return turnResult(rec, "@Antigravity 请接手 复核渲染。");
    return new Promise(() => {});
  });
  await f.relay.send(f.parent.id, "已有对话", { engine: f.writer.engine, memberId: f.writer.id });
  const first = f.send();
  await waitUntil(() => !f.parent.busy && f.relay.getTask(first.id).status === "interrupted", 4000);
  const source = f.relay.resumeTask(first.id);
  assert.equal(source.sessionId, f.parent.id);
  await waitUntil(() => f.calls.length === 4, 4000);
  const receipt = f.transfers()[0];
  assert.equal(receipt.groupTurn.sourceTaskId, source.id);
  assert.ok(f.relay.stageTaskRestart().includes(receipt.taskId));
  await f.relay.close();
  const savedState = JSON.parse(fs.readFileSync(path.join(f.relay.store.dataDir, "state.json"), "utf8"));
  const { relay, calls } = createFixture(t, { savedState, transport: "native-acp" });
  relay.activatePersistence();
  await relay.restartRecoveryReady;
  const previous = relay.getTask(receipt.taskId);
  assert.ok(previous.resumedBy, previous.restartBlockedReason || "direct sender's receipt was lost");
  await waitUntil(() => !relay.getSession(f.parent.id).busy && relay.getTask(previous.resumedBy).status === "completed", 5000);
  assert.deepEqual(calls.map(c => c.engine), ["antigravity"]);
});

test("checked restart continues only the original group lane and mirrors one reply per attempt", async t => {
  const old = reviewFixture(t, () => new Promise(() => {}), "free");
  const first = old.send();
  await waitUntil(() => old.calls.length === 1, 5000);
  const tail = old.relay.enqueueTask({ sessionId: old.parent.id, memberId: old.writer.id,
    text: "queued-question-for-writer", allowAutoMention: false });
  assert.deepEqual(old.relay.stageTaskRestart(), [first.id, tail.id]);
  await old.relay.close();
  const savedState = JSON.parse(fs.readFileSync(path.join(old.relay.store.dataDir, "state.json"), "utf8"));
  const { relay, calls } = createFixture(t, { savedState });
  relay.activatePersistence();
  await relay.restartRecoveryReady;
  const parent = relay.getSession(old.parent.id);
  for (const previous of [first, tail]) {
    const id = relay.getTask(previous.id).resumedBy;
    assert.ok(id, "eligible member task must have one continuation");
    const task = relay.getTask(id);
    assert.equal(task.sessionId, previous.laneSessionId);
    assert.equal(task.groupTurn.directSingle, true);
    await waitUntil(() => relay.getTask(id).status === "completed", 5000);
    const replies = parent.messages.filter(m => m.role === "agent" && m.taskId === id);
    assert.equal(replies.length, 1);
    assert.equal(replies[0].status, "completed");
  }
  assert.deepEqual(calls.map(c => c.engine), ["codex", "codex"]);
  assert.match(calls[0].text, /从中断处继续/);
  assert.match(calls[1].text, /queued-question-for-writer/);
});

for (const direct of [false, true]) test("V24 resumed review round-trip on " + (direct ? "the legacy parent" : "a member lane"), { timeout: 12000 }, async t => {
  const replies = ["", v24Review, "@GPT 请修复骑兵遮挡", "已修复"];
  const { relay, parent, writer, reviewer, calls, send, transfers } = reviewFixture(t, rec => {
    const index = rec.idx - (direct ? 2 : 1);
    return turnResult(rec, replies[index] || "准备", index === 0 ? "interrupted" : "completed");
  }, direct ? "mention" : "free");
  if (direct) await relay.send(parent.id, "已有对话", { engine: writer.engine, memberId: writer.id });
  const first = send();
  assert.equal(first.laneSessionId === parent.id, direct);
  await waitUntil(() => !parent.busy && relay.getTask(first.id).status === "interrupted", 4000);
  const halted = parent.groupChat;
  const resumed = relay.resumeTask(first.id);
  assert.equal(relay.resumeTask(first.id).id, resumed.id);
  await waitUntil(() => !parent.busy && relay.getTask(resumed.id).status === "completed", 5000);
  assert.deepEqual(transfers().map(m => m.groupTurn.targetMemberId), [reviewer.id, writer.id]);
  assert.match(calls.at(-2).text, /reports\/v24\.md/);
  assert.match(calls.at(-1).text, /请修复骑兵遮挡/);
  assert.doesNotMatch(calls.at(-1).text, /完成后请交给队友复审/, "the writer already received the original assignment");
  assert.equal(halted.status, "stopped");
  assert.notEqual(resumed.groupTurn.roundId, halted.roundId);
  assert.equal(transfers()[0].groupTurn.roundId, resumed.groupTurn.roundId);
  assert.equal(parent.groupChat.dispatchedCount, 3);
  assert.equal(parent.groupChat.status, "completed");
  assert.equal(relay.resumeTask(first.id).id, resumed.id);
  assert.equal(parent.groupChat.status, "completed");
  assert.equal(calls.length, direct ? 5 : 4);
});

for (const scenario of ["late", "stop", "late-stop", "late-failed"]) test("V24 exact terminal handoff " + scenario, { timeout: 12000 }, async t => {
  const pending = deferred();
  const { relay, calls, parent, send, transfers } = reviewFixture(t, rec => rec.idx === 1 ? pending.promise : turnResult(rec, "已复核"));
  const settled = [];
  const off = relay.subscribeTaskSettled(task => settled.push(task.id));
  t.after(off);
  const first = send();
  try {
    await waitUntil(() => calls.length === 1, 4000);
    const job = relay.getJob(first.laneSessionId);
    const base = { threadId: job.nativeId, turnId: "turn-1" };
    const wire = (method, params) => relay._onAdapterEvent(first.laneSessionId, { type: "notification", method, params }, job.adapter, job.engine);
    if (scenario.startsWith("late")) {
      pending.reject(Object.assign(new Error("turn/start 超时"), { code: "REQUEST_TIMEOUT", errorInfo: { category: "timeout", executionEnded: null } }));
      await waitUntil(() => job.awaitingConfirmation && !job.finalizing && settled.includes(first.id), 4000);
    }
    wire("turn/started", { ...base, attemptId: job.agentMsgId, turn: { id: base.turnId } });
    if (scenario.endsWith("stop")) {
      await relay.stop(parent.id, { targetLaneSessionId: first.laneSessionId, expectedTaskId: first.id });
      assert.equal(job.stopRequested, true);
    }
    wire("item/completed", { ...base, item: { type: "agentMessage", id: "answer", phase: "final_answer", text: v24Review } });
    wire("turn/completed", { ...base, turnId: "other", turn: { id: "other", status: "completed" } });
    assert.equal(transfers().length, 0);
    const status = scenario === "late-failed" ? "failed" : "completed";
    const event = { ...base, turn: { id: base.turnId, status } };
    wire("turn/completed", event);
    wire("turn/completed", event);
    pending.resolve(turnResult({ idx: 1 }, v24Review, status));
    await waitUntil(() => !parent.busy && relay.getTask(first.id).status === status, 4000);
    assert.equal(transfers().length, scenario === "late" ? 1 : 0);
    assert.equal(calls.length, scenario === "late" ? 2 : 1);
    assert.equal(settled.filter(id => id === first.id).length, 1);
    assert.deepEqual(parent.groupChat.activeTaskIds, []);
    if (scenario === "late") assert.match(calls[1].text, /请复审 V24/);
  } finally { pending.resolve(turnResult({ idx: 1 }, "清理")); }
});

test("V24 resume rolls back the new round and child on failed save, preserving another active round", { timeout: 12000 }, async t => {
  const hold = deferred();
  const { relay, parent, send, calls, reviewer, transfers } = reviewFixture(t, async rec => {
    if (rec.idx === 1) return turnResult(rec, "暂停", "interrupted");
    if (rec.idx === 2) await hold.promise;
    return turnResult(rec, rec.idx === 3 ? v24Review : "结果");
  });
  const initial = send();
  await waitUntil(() => !parent.busy && relay.getTask(initial.id).status === "interrupted", 4000);
  const next = send(reviewer);
  try {
    await waitUntil(() => calls.length === 2, 4000);
    const marker = parent.groupChat.roundId;
    const previous = JSON.stringify(parent);
    const taskIds = Object.keys(relay.store.state.tasks);
    const save = relay.saveNow;
    relay.saveNow = () => { throw Error("synthetic-group-resume-save"); };
    try {
      assert.throws(() => relay.resumeTask(initial.id), /synthetic-group-resume-save/);
    } finally { relay.saveNow = save; }
    assert.equal(JSON.stringify(parent), previous);
    assert.deepEqual(Object.keys(relay.store.state.tasks), taskIds);
    assert.equal(relay.getTask(initial.id).resumedBy, null);
    const child = relay.resumeTask(initial.id);
    assert.equal(parent.groupConcurrentRounds[marker].activeTaskIds[0], next.id);
    await waitUntil(() => relay.getTask(child.id).status === "completed", 4000);
    assert.equal(transfers().length, 1);
    assert.equal(relay.getTask(transfers()[0].taskId).status, "queued");
  } finally { hold.resolve(); }
  await waitUntil(() => calls.length === 4 && !parent.busy, 4000);
  assert.equal(parent.groupConcurrentRounds, undefined);
  assert.equal(transfers().length, 1);
});

test("editing or recalling a resumed V24 @ section keeps the original bubble and pinned recipient", async t => {
  const { relay, parent, body } = addressedFixture(t);
  relay.canRunTask = () => false;
  const text = "编写接口 @反重力 验收地图";
  const { groupTaskIds: [first, second] } = relay.enqueueTask(body(text, "resume-edit"));
  await relay.cancelTask(second);
  const child = relay.resumeTask(second);
  relay.editQueuedTask(child.id, { text: "复审地图" });
  assert.equal(parent.messages.find(m => m.role === "user").text, text);
  assert.equal(relay.recallQueuedTask(child.id, { sessionId: parent.id, draftText: "" }).draft.text, "@Antigravity 复审地图");
  await relay.cancelTask(first);
  const writer = relay.resumeTask(first);
  assert.equal(relay.recallQueuedTask(writer.id, { sessionId: parent.id, draftText: "" }).draft.text, "@Codex 编写接口");
});

for (const quit of [false, true]) test("V24 pending group ends without dispatch on " + (quit ? "verified shutdown" : "manual release"), async t => {
  const { relay, parent, send, calls, transfers } = reviewFixture(t, () => {
    throw Object.assign(new Error("turn/start 超时"), { code: "REQUEST_TIMEOUT", errorInfo: { category: "timeout", executionEnded: null } });
  });
  const first = send();
  await waitUntil(() => {
    const job = relay.getJob(first.laneSessionId);
    return job?.awaitingConfirmation && !job.finalizing;
  }, 4000);
  assert.equal(parent.groupChat.status, "active");
  if (quit) await relay.close();
  else await relay.confirmExecutionEnded(first.laneSessionId);
  assert.equal(calls.length, 1);
  assert.equal(transfers().length, 0);
  assert.deepEqual(parent.groupChat.activeTaskIds, []);
  assert.equal(parent.groupChat.status, "stopped");
});

const plainReview = v24Review.replaceAll("**", "");

for (const mode of ["mention", "free"]) test("V24 reload recovers a pre-upgrade continuation of the same member in " + mode, async t => {
  const f = reviewFixture(t, rec => turnResult(rec, "", "interrupted"), mode);
  const first = f.send();
  await waitUntil(() => !f.parent.busy && f.relay.getTask(first.id).status === "interrupted", 4000);
  let current = first;
  for (let i = 0; i < 2; i++) {
    current = f.relay.resumeTask(current.id);
    await waitUntil(() => !f.parent.busy && f.relay.getTask(current.id).status === "interrupted", 4000);
    // Older releases retained the resume links but did not persist groupTurn.
    const old = f.relay.store.state.tasks[current.id];
    delete old.groupTurn;
    delete old.input.groupTurn;
  }
  const snapshot = structuredClone(f.relay.store.state);
  const { relay, calls } = createFixture(t, {
    savedState: snapshot,
    onTurn: rec => turnResult(rec, rec.idx === 1 ? plainReview : "已复审"),
  });
  const parent = relay.getSession(f.parent.id);
  const resumed = relay.resumeTask(current.id);
  assert.equal(relay.resumeTask(current.id).id, resumed.id);
  await waitUntil(() => !parent.busy && relay.getTask(resumed.id).status === "completed", 4000);
  const receipts = parent.messages.filter(m => m.kind === "group_turn");
  assert.deepEqual(receipts.map(m => m.groupTurn.targetMemberId), [f.reviewer.id]);
  assert.equal(receipts[0].groupTurn.sourceTaskId, resumed.id);
  assert.equal(resumed.groupTurn.triggerUserMessageId, first.groupTurn.triggerUserMessageId);
  assert.notEqual(resumed.groupTurn.roundId, first.groupTurn.roundId);
  assert.equal(relay.getTask(current.id).groupTurn, undefined, "never rewrite an old attempt");
  assert.equal(calls.length, 2);
  assert.match(calls[1].text, /请复审 V24，重点检查骑兵密集交战时的遮挡/);
});

test("a missing group turn cannot be inherited through a broken link or another identity", async t => {
  const f = reviewFixture(t, rec => turnResult(rec, "", "interrupted"));
  const first = f.send();
  await waitUntil(() => !f.parent.busy && f.relay.getTask(first.id).status === "interrupted", 4000);
  const middle = f.relay.resumeTask(first.id);
  await waitUntil(() => !f.parent.busy && f.relay.getTask(middle.id).status === "interrupted", 4000);
  for (const alter of [
    task => { delete task.resumedBy; },
    task => { task.input.memberId = f.reviewer.id; },
    task => { task.input.engine = "antigravity"; },
    task => { task.input.spaceId = "other-space"; },
    task => { task.spaceId = "other-space"; },
    task => { task.workflowId = "another-workflow"; },
    task => { delete task.groupTurn; delete task.input.groupTurn; },
  ]) {
    const savedState = structuredClone(f.relay.store.state);
    delete savedState.tasks[middle.id].groupTurn;
    delete savedState.tasks[middle.id].input.groupTurn;
    alter(savedState.tasks[first.id]);
    const { relay, calls } = createFixture(t, { savedState, onTurn: rec => turnResult(rec, plainReview) });
    const resumed = relay.resumeTask(middle.id);
    await waitUntil(() => !relay.getSession(f.parent.id).busy && relay.getTask(resumed.id).status === "completed", 4000);
    assert.equal(resumed.groupTurn, undefined, String(alter));
    assert.equal(calls.length, 1);
  }
});

test("an independent engine send cannot cancel a pending member handoff or issue one itself", async t => {
  const gate = deferred();
  const { relay, parent, calls, send, transfers } = reviewFixture(t, rec =>
    rec.idx === 1 ? gate.promise : turnResult(rec, rec.engine === "codex" ? plainReview : "已复审"));
  const first = send();
  try {
    await waitUntil(() => calls.length === 1, 4000);
    const direct = relay.enqueueTask({ sessionId: parent.id, memberId: null, engine: "codex", text: "独立发送" });
    assert.equal(direct.groupTurn, undefined);
    assert.equal(transfers().length, 0);
    gate.resolve(turnResult({ idx: 1 }, plainReview));
    await waitUntil(() => !parent.busy && relay.getTask(first.id).status === "completed"
      && relay.getTask(direct.id).status === "completed", 4000);
    assert.deepEqual(transfers().map(m => m.groupTurn.sourceTaskId), [first.id]);
    assert.equal(calls.length, 3);
    assert.equal(parent.groupChat.status, "completed");
  } finally { gate.resolve(turnResult({ idx: 1 }, "")); }
});

for (const scenario of ["snapshot", "phase-at-start", "legacy-item", "late-snapshot", "late-stage", "late-conflict", "before-ack",
  "during-save", "during-save-failed",
  "repeated", "conflicting", "wrong-scope", "foreign-start", "failed"]) {
  test("V24 public stage " + scenario, async t => {
    const { extractFinalAgentAnswer, assembleAgentText } = require("../../probes/lib/codex-events");
    const gate = deferred();
    const { relay, calls, send, parent, transfers } = reviewFixture(t, rec =>
      rec.idx === 1 ? gate.promise : turnResult(rec, "已复审"));
    const capture = deferred();
    const saving = scenario.startsWith("during-save");
    if (saving) {
      relay.patchSettings({ autoCollectArtifacts: true });
      relay.beforeTurn = async () => ({});
      relay.afterTurn = () => capture.promise;
    }
    const first = send();
    try {
      await waitUntil(() => calls.length === 1, 4000);
      const job = relay.getJob(first.laneSessionId);
      const base = { threadId: job.nativeId, turnId: "turn-1" };
      const wire = (method, params) => relay._onAdapterEvent(first.laneSessionId,
        { type: "notification", method, params: { ...base, ...params } }, job.adapter, job.engine);
      wire("turn/started", { turn: { id: base.turnId }, nativeStartUnconfirmed: scenario === "before-ack" });
      if (saving || scenario.startsWith("late-")) {
        gate.reject(Object.assign(new Error("turn/start 超时"), { code: "REQUEST_TIMEOUT",
          errorInfo: { category: "timeout", executionEnded: null } }));
        await waitUntil(() => job.awaitingConfirmation && (saving ? job.finalizing : !job.finalizing && relay.getTask(first.id).status !== "running"), 4000);
      }
      const stage = { type: "agentMessage", id: "stage", phase: "commentary", text: plainReview };
      const tail = { type: "agentMessage", id: "final", phase: "final_answer", text: "尚未收到签收。" };
      const items = [stage, tail];
      if (saving) {
        wire("item/started", { item: { ...stage, text: "" } });
        delete stage.phase;
        wire("item/completed", { item: stage });
        assert.equal(transfers().length, 0, "the engine has not confirmed a successful outcome");
        items.shift();
      } else if (scenario === "legacy-item") {
        wire("item/completed", { item: { type: "agentMessage", phase: "commentary", text: plainReview } });
        assert.equal(transfers().length, 1);
        items.shift();
      } else if (scenario === "phase-at-start") {
        wire("item/started", { item: { ...stage, text: "" } });
        delete stage.phase;
        wire("item/completed", { item: stage });
        assert.equal(transfers().length, 1, "a completed public stage can start a review before the final");
      } else if (scenario === "late-stage" || scenario === "late-conflict") {
        wire("item/completed", { item: stage });
        assert.equal(transfers().length, 0, "pending until the native result is certain");
        if (scenario === "late-conflict") items[0] = { ...stage, text: "本轮无人需要复审。" };
        else items.shift();
      } else if (scenario === "foreign-start") {
        wire("item/started", { item: { ...stage, text: "", threadId: "foreign" } });
        delete stage.phase;
        wire("item/completed", { item: stage });
      } else if (scenario === "conflicting") {
        items.unshift({ ...stage, text: "没有发出邀请" });
      } else if (scenario === "wrong-scope") {
        wire("turn/completed", { turn: { id: "other", status: "completed", items: [...items] } });
        stage.threadId = "foreign";
        items.unshift({ ...stage, id: "tool", type: "commandExecution" }, { ...stage, id: "thought", type: "reasoning" });
      } else if (scenario === "repeated") {
        wire("item/completed", { item: stage });
      }
      const status = scenario.endsWith("failed") ? "failed" : "completed";
      wire("turn/completed", { turn: { id: base.turnId, status, items } });
      if (scenario === "before-ack") {
        assert.equal(transfers().length, 0);
        wire("turn/started", { turn: { id: base.turnId }, attemptId: job.agentMsgId });
      }
      capture.resolve();
      const { text, ...answer } = extractFinalAgentAnswer(job.events, base);
      assert.equal(text, tail.text);
      gate.resolve({ ...turnResult({ idx: 1 }, text, status), answer, displayText: assembleAgentText(job.events, base) });
      await waitUntil(() => !parent.busy && relay.getTask(first.id).status === status, 4000);
      const expected = ["wrong-scope", "foreign-start", "late-conflict", "conflicting", "failed", "during-save-failed"].includes(scenario) ? 0 : 1;
      assert.equal(transfers().length, expected);
      assert.equal(calls.length, 1 + expected);
      if (expected) {
        assert.match(calls[1].text, /请复审 V24/);
        assert.match(calls[1].text, /reports\/v24\.md/);
      }
    } finally { capture.resolve(); gate.resolve(turnResult({ idx: 1 }, "")); }
  });
}
