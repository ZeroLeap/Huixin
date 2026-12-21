"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { createRelay } = require("../lib/relay");
const { createMemoryVault } = require("../lib/model-sources");
const { plan } = require("../../v05/js/group-address");
const { waitUntil } = require("./helpers");

const privateMarkers = /fixture-identity\.pem|FIXTURE_KEY_CONTENT|fixture-connection-id|"connectionId"|"bindingId"/;
const web = /worker@web\.example:2222/;
const db = /reader@db\.example:2200/;

async function fixture(t, { group = false, replies = [] } = {}) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "mh-ssh-delivery-"));
  const project = path.join(home, "project");
  const dataDir = path.join(home, "data");
  const sshDir = path.join(dataDir, ".ssh");
  await fs.mkdir(project);
  await fs.mkdir(sshDir, { recursive: true });
  await fs.writeFile(path.join(sshDir, "fixture-identity.pem"), "FIXTURE_KEY_CONTENT");
  await fs.writeFile(path.join(sshDir, "config"), [
    "Host database", "  HostName db.example", "  Port 2200", "  User reader",
    "  IdentityFile ~/.ssh/fixture-identity.pem", "Host ignored", "  HostName unselected.example",
  ].join("\n"));
  const turns = [], steers = [];
  const release = Promise.withResolvers();
  const endTurns = () => release.resolve({ status: "completed", text: "done", completed: { status: "completed" } });
  let serial = 0;
  const relay = createRelay({
    dataDir, libraryHome: home, artifactTimer: false, schedules: { timer: false }, projectMenu: { timer: false },
    integrationEnv: {}, skillRoots: [], mcpSources: [], modelSourceVault: createMemoryVault(),
    resolveEngines: () => [], git: { run: async () => ({ ok: false }) },
    harnessScanner: { peek: () => [], subscribe: () => () => {}, status: () => ({}), async close() {} },
    nativeHistory: { home, roots: { codex: [], claude: [], grok: [], kimi: [], kimi2: [], pi: [], dsh: [] } },
    sshOptions: { sshDir, spawnProcess: () => assert.fail("SSH must stay offline") },
    createCodex: () => ({
      canSteer: true, async initialize() {}, async start() {},
      async threadStart() { return { thread: { id: "fixture-thread-" + ++serial } }; },
      async runTurn(req) {
        const index = turns.push(req);
        if (!replies.length) return release.promise;
        return { status: "completed", completed: { status: "completed" }, turnId: "turn-" + index,
          text: replies[index - 1] || "done", answer: { selection: "final_answer" } };
      },
      async turnSteer(req) { steers.push(req); return { turnId: req.expectedTurnId }; },
      async close() { return { exited: true, processExitConfirmed: true }; },
    }),
  });
  t.after(async () => {
    endTurns();
    try { await waitUntil(() => !relay.jobs.size, 5000); }
    finally {
      await relay.close();
      const root = await fs.realpath(home);
      assert.equal(path.dirname(root), await fs.realpath(os.tmpdir()));
      assert.match(path.basename(root), /^mh-ssh-delivery-/);
      await fs.rm(root, { recursive: true, force: true });
    }
  });
  relay.patchSettings({ autoCollectArtifacts: false, maxConcurrentTasks: 4, maxConcurrentPerEngine: 4 });
  const { host } = await relay.sshWorkspace.dispatch("POST", "/api/ssh/hosts/save", {
    alias: "web", host: "web.example", user: "worker", port: 2222, remotePath: "/srv/fixture-app",
  });
  const space = group && relay.createSpace({
    name: "Fixture", mode: "free", folders: [project],
    members: ["A", "B"].map(name => ({ name, engine: "codex", executionMode: "project", brief: "Example /ssh ignored" })),
  }).space;
  const session = relay.createSession({ project, engine: "codex", ...(space && { spaceId: space.id }) });
  const checkHistory = async (ids = []) => {
    const disk = JSON.parse(await fs.readFile(path.join(dataDir, "state.json"), "utf8"));
    for (const id of new Set([session.id, ...ids])) {
      for (const history of [relay.getSession(id).messages, disk.sessions[id].messages]) {
        const raw = JSON.stringify(history);
        assert.doesNotMatch(raw, privateMarkers);
        assert.doesNotMatch(raw, /(?:web|db|bound|unselected)\.example|\/srv\/fixture-app|本轮关联 SSH 目标主机/);
      }
    }
  };
  return { relay, session, host, space, turns, steers, endTurns, checkHistory };
}

// Hold the adapter open so both direct and queued steers go through the real
// scheduler, group projection and receipt store.
async function activeFixture(t, group = false) {
  const f = await fixture(t, { group });
  const { relay, session, host, turns } = f;
  if (!group) {
    relay.sshWorkspace.getConnection = id => ({ id, host: "bound.example", port: 22, status: "connected" });
    await relay.sshChat.dispatch("POST", "/api/sessions/" + session.id + "/ssh/bind", {
      connectionId: "fixture-connection-id", expectedBindingId: null,
    });
  }
  const enqueue = async (text, sshHostIds) => relay.enqueueTask(await relay.prepareSshSubmission(session.id, {
    sessionId: session.id, text, sshHostIds, ...(group && { groupBroadcast: true }),
  }));
  const first = await enqueue("Initial /ssh web", [host.id]);
  const ids = group ? first.groupTaskIds : [first.id];
  assert.equal(ids.length, group ? 2 : 1);
  await waitUntil(() => turns.length === ids.length, 5000);
  const jobs = ids.map(id => {
    const job = relay.getJob(relay.getTask(id).sessionId);
    relay._onAdapterEvent(job.sessionId, { type: "notification", method: "turn/started",
      params: { threadId: job.nativeId, turn: { id: "turn-" + id } } }, job.adapter, "codex");
    return job;
  });
  return { ...f, jobs, enqueue, checkHistory: () => f.checkHistory(jobs.map(job => job.sessionId)) };
}

function inputText(req) {
  assert.doesNotMatch(JSON.stringify(req), privateMarkers);
  const text = req.input.filter(item => item.type === "text").map(item => item.text).join("\n");
  assert.doesNotMatch(text, /unselected\.example/);
  return text;
}

test("single turn and direct steer isolate SSH context and include host selection in retry identity", async t => {
  const { relay, session, jobs, host, turns, steers, checkHistory } = await activeFixture(t);
  const initial = inputText(turns[0]);
  assert.match(initial, /bound\.example/);
  assert.equal(initial.split("worker@web.example:2222").length - 1, 1);
  const body = { expectedTurnId: jobs[0].turnId, clientRequestId: "direct-host",
    text: "Compare /ssh database", sshHostIds: [host.id] };
  const result = await relay.steer(session.id, body);
  assert.equal(result.message.text, body.text);
  const text = inputText(steers[0]);
  assert.match(text, web);
  assert.match(text, db);
  await relay.sshWorkspace.dispatch("POST", "/api/ssh/hosts/remove", { id: host.id });
  const replay = await relay.steer(session.id, body);
  assert.equal(replay.message.id, result.message.id);
  await assert.rejects(relay.steer(session.id, { ...body, sshHostIds: ["database"] }), { statusCode: 409 });
  assert.equal(steers.length, 1);
  await checkHistory();
});

test("missing explicit or inline SSH target rejects a steer before dispatch without adding a user message", async t => {
  const { relay, session, jobs, steers } = await activeFixture(t);
  for (const input of [
    { text: "Check state", sshHostIds: ["unknown"], clientRequestId: "missing-host" },
    { text: "/ssh unknown inspect", clientRequestId: "unknown-inline" },
  ]) {
    await assert.rejects(relay.steer(session.id, {
      ...input, expectedTurnId: jobs[0].turnId,
    }), { deliveryState: "rejected" });
  }
  assert.equal(steers.length, 0);
  assert.equal(session.messages.some(m => m.steer), false);
});

test("concurrent SSH lookups may not deliver the same steer twice", async t => {
  const { relay, session, jobs, steers } = await activeFixture(t);
  const send = () => relay.steer(session.id, {
    text: "/ssh database check", expectedTurnId: jobs[0].turnId, clientRequestId: "same-id",
  });
  const results = await Promise.allSettled([send(), send()]);
  assert.ok(results.some(r => r.status === "fulfilled" && r.value.delivery.state === "accepted"));
  assert.equal(steers.length, 1);
  assert.match(inputText(steers[0]), db);
  assert.equal(session.messages.filter(m => m.steer).length, 1);
});

test("a steer must not reach a closing turn after asynchronous SSH resolution", async t => {
  const { relay, session, jobs: [job], steers } = await activeFixture(t);
  const lookup = relay.sshWorkspace.resolveHostRefs;
  relay.sshWorkspace.resolveHostRefs = async (...args) => {
    const result = await lookup(...args);
    job.closingTurnId = job.turnId;
    return result;
  };
  await assert.rejects(relay.steer(session.id, {
    text: "/ssh database check", expectedTurnId: job.turnId, clientRequestId: "turn-closed",
  }), { deliveryState: "rejected" });
  assert.equal(job.closingTurnId, job.turnId);
  assert.equal(steers.length, 0);
});

test("group direct steer reaches only the selected lane and leaves both timelines unexpanded", async t => {
  const { relay, session, jobs, turns, steers, checkHistory } = await activeFixture(t, true);
  for (const turn of turns) assert.match(inputText(turn), web);
  const job = jobs[1];
  const body = { expectedTurnId: job.turnId, clientRequestId: "direct-lane", memberId: job.memberId,
    laneSessionId: job.sessionId, text: "/ssh database inspect", sshHostIds: ["database"] };
  await relay.steer(session.id, body);
  assert.equal(steers.length, 1);
  assert.equal(steers[0].threadId, job.nativeId);
  assert.match(inputText(steers[0]), db);
  assert.doesNotMatch(inputText(steers[0]), web);
  assert.equal(session.messages.find(m => m.steer).text, body.text);
  assert.equal(relay.getSession(job.sessionId).messages.find(m => m.steer).text, body.text);
  assert.equal(relay.getSession(jobs[0].sessionId).messages.some(m => m.steer), false);
  await checkHistory();
});

test("queued broadcast steers consume the saved selection once per lane without re-parsing briefs or history", async t => {
  const { relay, session, jobs, enqueue, steers, checkHistory } = await activeFixture(t, true);
  const text = "Check the second host";
  const queued = await enqueue(text, ["database"]);
  for (const id of queued.groupTaskIds) {
    const job = relay.getJob(relay.getTask(id).sessionId);
    const action = { expectedTurnId: job.turnId, clientRequestId: "queue-" + id };
    await relay.steerQueuedTask(id, action);
    await relay.steerQueuedTask(id, action);
  }
  assert.equal(steers.length, 2);
  assert.deepEqual(steers.map(s => s.threadId).sort(), jobs.map(job => job.nativeId).sort());
  for (const steer of steers) {
    assert.match(inputText(steer), db);
    assert.doesNotMatch(inputText(steer), web);
  }
  assert.equal(session.messages.filter(m => m.role === "user" && m.text === text).length, 1);
  await checkHistory();
});

test("a changed host record blocks both queued steering and subsequent normal dispatch", async t => {
  const { relay, jobs, host, enqueue, steers, turns, endTurns } = await activeFixture(t);
  const task = await enqueue("Check service", [host.id]);
  assert.equal(relay.getTask(task.id).status, "queued");
  await relay.sshWorkspace.dispatch("POST", "/api/ssh/hosts/save", {
    id: host.id, alias: "web", host: "replacement.example", user: "worker", port: 2222, remotePath: "/srv/fixture-app",
  });
  await assert.rejects(relay.steerQueuedTask(task.id, {
    expectedTurnId: jobs[0].turnId, clientRequestId: "stale-host",
  }), { deliveryState: "rejected" });
  assert.equal(steers.length, 0);
  assert.equal(relay.getTask(task.id).status, "queued");
  endTurns();
  await waitUntil(() => ["failed", "completed"].includes(relay.getTask(task.id).status), 5000);
  const settled = relay.getTask(task.id);
  assert.equal(settled.status, "failed");
  assert.equal(settled.errorCode, "SSH_TARGET_CHANGED");
  assert.match(settled.error, /SSH/);
  assert.equal(turns.length, 1);
});

test("task replay checks SSH selection and mode even after removal, and legacy live IDs stay private", async t => {
  const { relay, session, host, turns } = await activeFixture(t);
  const request = { sessionId: session.id, text: "Inspect", sshHostIds: [host.id], collaborationMode: "plan", clientRequestId: "pinned" };
  const submit = async body => relay.enqueueTask(await relay.prepareSshSubmission(session.id, body));
  const task = await submit(request);
  assert.equal(task.status, "queued");
  assert.throws(() => relay.editQueuedTask(task.id, { text: "Inspect /ssh database" }), { statusCode: 409 });
  await relay.sshWorkspace.dispatch("POST", "/api/ssh/hosts/remove", { id: host.id });
  assert.equal((await submit(request)).id, task.id);
  await assert.rejects(submit({ ...request, sshHostIds: ["database"] }), { statusCode: 409 });
  await assert.rejects(submit({ ...request, collaborationMode: "default" }), { statusCode: 409 });
  const draft = relay.recallQueuedTask(task.id, { sessionId: session.id }).draft;
  assert.deepEqual(draft.sshHostIds, [host.id]);
  assert.equal(draft.collaborationMode, "plan");
  const old = "7c6a492a-09db-4620-91f1-5c8122d07b30";
  relay.store.state.tasks[task.id].input.sshHostIds = [old];
  const projection = relay.getTask(task.id);
  assert.equal(projection.input.sshSelectionInvalid, true);
  assert.equal(JSON.stringify(projection).includes(old), false);
  assert.equal(turns.length, 1);
});

test("queued group edits cannot promote a broadcast to a swarm, or retarget its SSH chips on replay", async t => {
  const { relay, session, host } = await activeFixture(t, true);
  const req = { sessionId: session.id, groupBroadcast: true, text: "Review", sshHostIds: [host.id], clientRequestId: "broadcast" };
  const submit = async body => relay.enqueueTask(await relay.prepareSshSubmission(session.id, body));
  const task = await submit(req);
  assert.equal((await submit(req)).id, task.id);
  await assert.rejects(submit({ ...req, sshHostIds: ["database"] }), { statusCode: 409 });
  for (const id of task.groupTaskIds) {
    assert.throws(() => relay.editQueuedTask(id, { text: "/swarm new job" }), { statusCode: 409 });
    assert.equal(relay.getTask(id).status, "queued");
    await relay.cancelTask(id);
  }
});

test("workflow targets come from the explicit selection and user goal, never the step template", async t => {
  const { relay, session, host, turns, checkHistory } = await fixture(t, { replies: ["done"] });
  const body = {
    sessionId: session.id, goal: "Compare /ssh database", autoStart: true,
    sshHostIds: [host.id], clientRequestId: "workflow-target",
    steps: [{ engine: "codex", text: "Step template /ssh ignored" }],
  };
  const flow = relay.createWorkflow(await relay.prepareSshSubmission(session.id, body, true));
  await waitUntil(() => relay.getWorkflow(flow.id).status === "completed", 5000);
  assert.equal(turns.length, 1);
  const text = inputText(turns[0]);
  assert.match(text, web);
  assert.match(text, db);
  assert.throws(() => relay.createWorkflow({ ...body, sshHostIds: ["database"] }), { statusCode: 409 });
  await checkHistory();
});

test("agent-authored handoff cannot activate a new SSH target in a recipient lane", async t => {
  const { relay, session, space, turns, checkHistory } = await fixture(t, {
    group: true, replies: ["@B 请接手 核对 /ssh database", "done"],
  });
  relay.enqueueTask({ sessionId: session.id, memberId: space.members[0].id, text: "Review" });
  await waitUntil(() => turns.length === 2 && !session.busy, 5000);
  const handoff = session.messages.find(m => m.groupTurn?.kind === "handoff");
  assert.equal(handoff.groupTurn.targetMemberId, space.members[1].id);
  const recipient = inputText(turns[1]);
  assert.match(recipient, /\/ssh database/);
  assert.doesNotMatch(recipient, /db\.example|本轮关联 SSH 目标主机/);
  await checkHistory(Object.values(session.groupLanes));
});

test("addressed SSH commands keep composer host selections scoped to each member's own text", async t => {
  const { relay, session, host, space, turns, checkHistory } = await fixture(t, { group: true, replies: ["done"] });
  const text = "@A /ssh web inspect app\n@B /ssh database inspect queries";
  const first = space.members[0].id;
  const draft = plan(space, text, first);
  assert.equal(draft.split, true);
  const task = relay.enqueueTask(await relay.prepareSshSubmission(session.id, {
    sessionId: session.id, memberId: first, groupDefaultMemberId: first, groupMembers: draft.addresses,
    text, sshHostIds: [host.id, "database"],
  }));
  assert.equal(task.groupTaskIds.length, 2);
  await waitUntil(() => turns.length === 2 && !session.busy, 5000);
  const prompts = turns.map(inputText);
  const left = prompts.find(p => p.includes("inspect app"));
  const right = prompts.find(p => p.includes("inspect queries"));
  assert.match(left, web);
  assert.doesNotMatch(left, /db\.example/);
  assert.match(right, db);
  assert.doesNotMatch(right, /web\.example|\/srv\/fixture-app/);
  await checkHistory(Object.values(session.groupLanes));
});
