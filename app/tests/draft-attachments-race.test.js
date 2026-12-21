"use strict";

// Private fixtures, loopback only, no native tools or model calls.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const cp = require("node:child_process");
for (const key of ["spawn", "spawnSync", "fork", "exec", "execSync", "execFile", "execFileSync"]) {
  cp[key] = () => { throw Error("unexpected native process"); };
}
globalThis.fetch = () => { throw Error("unexpected network call"); };
const { createRelay } = require("../lib/relay");
const { createAppServer } = require("../lib/http");
const { createMemoryVault } = require("../lib/model-sources");

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==";
const ids = session => session.draftAttachments.map(a => a.id);
function fixture(t, options = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "mh-draft-race-"));
  const project = path.join(home, "project"), dataDir = path.join(home, "data");
  fs.mkdirSync(project);
  const vault = createMemoryVault();
  vault.get = () => { throw Error("unexpected credential lookup"); };
  const settings = {
    dataDir, libraryHome: home, skillRoots: [], mcpSources: [], integrationEnv: {}, modelSourceVault: vault,
    nativeHistory: { home, roots: { codex: [], grok: [], claude: [], kimi: [], kimi2: [], pi: [], dsh: [] } },
    artifactTimer: false, schedules: { timer: false }, projectMenu: { timer: false },
    resolveEngines: () => [], git: { run: async () => ({ ok: false }) },
    harnessScanner: { peek: () => [], subscribe: () => () => {}, status: () => ({}), async close() {} },
    createCodex: () => ({
      async start() { options.onStart?.(); if (options.failStartup) throw Error("synthetic boot failure"); },
      async initialize() {}, async threadStart() { return { thread: { id: "test-thread" } }; },
      async runTurn() { return { status: "completed", completed: { status: "completed" }, text: "ok", turnId: "test-turn" }; },
      async close() { return { exited: true, processExitConfirmed: true }; },
    }),
  };
  const relay = createRelay(settings);
  let active = relay;
  relay.store.state.settings.autoCollectArtifacts = false;
  const stop = async () => {
    for (const job of active.jobs.values()) if (job.synthetic) {
      active.jobs.delete(job.sessionId);
      active.getSession(job.sessionId).busy = false;
    }
    await active.close();
  };
  t.after(async () => {
    await stop();
    assert.equal(path.dirname(path.resolve(home)), path.resolve(os.tmpdir()));
    assert.match(path.basename(home), /^mh-draft-race-/);
    fs.rmSync(home, { recursive: true, force: true });
  });
  const session = extra => relay.createSession({ project, engine: "codex", ...extra });
  const upload = (owner, key) => relay.addAttachment(owner.id,
    { name: key + ".png", data: png, mime: "image/png", clientRequestId: key });
  const group = () => relay.createSpace({ name: "test team", mode: "free", folders: [project],
    members: ["A", "B"].map(name => ({ name, engine: "codex", executionMode: "project" })) }).space;
  const disk = owner => JSON.parse(fs.readFileSync(path.join(dataDir, "state.json"), "utf8")).sessions[owner.id];
  const steer = (owner, turnSteer, memberId) => {
    owner.busy = true;
    relay.jobs.set(owner.id, {
      sessionId: owner.id, synthetic: true, engine: "codex", protocol: "codex", memberId,
      nativeId: "thread", turnId: "turn", consumeEvents: true, pendingApprovals: new Map(),
      adapter: { canSteer: true, turnSteer },
    });
  };
  return { relay, session, upload, group, disk, steer, project,
    async restart() { await stop(); active = createRelay(settings); return active; } };
}

function post(port, route, input) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: "127.0.0.1", port, path: route, method: "POST",
      headers: { Origin: "http://127.0.0.1:" + port, "Content-Type": "application/json" } }, res => {
      const chunks = [];
      res.on("data", c => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString()) }));
    });
    req.on("error", reject);
    req.setTimeout(5000, () => req.destroy(Error("synthetic request timeout")));
    req.end(JSON.stringify(input));
  });
}

test("direct send pins implicit files before its first await and preserves a later identical draft", async t => {
  const { relay, session, upload, disk } = fixture(t);
  const owner = session(), first = upload(owner, "first");
  relay.patchSession(owner.id, { draft: "same" });
  const sent = relay.send(owner.id, "same");
  const later = upload(owner, "later");
  relay.patchSession(owner.id, { draft: "" });
  relay.patchSession(owner.id, { draft: "same" });
  await sent;
  assert.equal(owner.messages.at(-1).status, "completed", owner.messages.at(-1).error);
  assert.deepEqual(owner.messages.find(m => m.role === "user").attachments.map(a => a.id), [first.id]);
  assert.equal(upload(owner, "first").id, first.id);
  assert.deepEqual(ids(disk(owner)), [later.id]);
  assert.equal(disk(owner).draft, "same");
});

test("all HTTP task intake paths snapshot the draft before model checks and preserve later uploads", async t => {
  const { relay, session, upload, disk, project } = fixture(t);
  relay.canRunTask = () => false;
  const server = createAppServer({ relay, port: 0, publicDir: project });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    for (const suffix of ["tasks", "messages", "global"]) {
      const owner = session(), first = upload(owner, "first-" + suffix);
      relay.patchSession(owner.id, { draft: "sent" });
      let next;
      relay.healLegacyNativeHistoryBinding = async () => {
        next = upload(owner, "next-" + suffix);
        relay.patchSession(owner.id, { draft: "next" });
      };
      const route = suffix === "global" ? "/api/tasks" : "/api/sessions/" + owner.id + "/" + suffix;
      const response = await post(server.address().port, route, { sessionId: owner.id, text: "sent", async: true });
      assert.equal(response.status, 202, JSON.stringify(response.body));
      assert.deepEqual(relay.getTask(response.body.task.id).input.attachments, [first.id]);
      assert.deepEqual(ids(disk(owner)), [next.id]);
      assert.equal(disk(owner).draft, "next");
    }
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

test("parallel group acceptance consumes only submitted parent files, recall returns the original parent id once", async t => {
  const { relay, session, group, upload, disk } = fixture(t);
  relay.canRunTask = () => false;
  const space = group(), parent = session({ spaceId: space.id });
  const sent = upload(parent, "sent"), unsent = upload(parent, "unsent");
  parent.draft = "another draft";
  const submit = { sessionId: parent.id, groupBroadcast: true, text: "inspect", clearDraft: true,
    attachments: [sent.id], clientRequestId: "group-submit" };
  const receipt = relay.enqueueTask(submit);
  assert.equal(receipt.groupTaskIds.length, 2);
  assert.deepEqual(ids(disk(parent)), [unsent.id]);
  assert.equal(parent.draft, "another draft");
  const recall = () => relay.recallQueuedTaskAsync(receipt.id, { sessionId: parent.id, draftAttachmentIds: [unsent.id] });
  const restored = await recall();
  assert.deepEqual(restored.draft.attachments.map(a => a.id), [sent.id]);
  assert.equal(relay.enqueueTask(submit).id, receipt.id);
  assert.deepEqual((await recall()).draft, restored.draft);
  assert.deepEqual(ids(disk(parent)), [unsent.id, sent.id]);
});

test("group steer ACK leaves the other editor and newer text untouched, including upload and ACK retries", async t => {
  const { relay, session, group, upload, steer, disk } = fixture(t);
  const space = group(), memberId = space.members[0].id;
  const parent = session({ spaceId: space.id, memberId });
  const lane = session({ spaceId: space.id, memberId, parentSessionId: parent.id });
  lane.groupLane = { parentSessionId: parent.id, memberId };
  parent.groupLanes = { [memberId]: lane.id };
  const sent = upload(parent, "sent"), other = upload(lane, "other");
  parent.draft = lane.draft = "same";
  let finish, calls = 0;
  steer(lane, () => new Promise(resolve => { calls++; finish = resolve; }), memberId);
  const body = { laneSessionId: lane.id, memberId, text: "same", expectedTurnId: "turn",
    clientRequestId: "ack", attachments: [sent.id] };
  const pending = relay.steer(parent.id, body);
  assert.equal(upload(parent, "sent").id, sent.id);
  assert.throws(() => relay.removeAttachment(parent.id, sent.id), { statusCode: 409 });
  const later = upload(parent, "later");
  relay.patchSession(parent.id, { draft: "edit" });
  relay.patchSession(parent.id, { draft: "same" });
  finish({ turnId: "turn" });
  await pending;
  await relay.steer(parent.id, body);
  assert.equal(calls, 1);
  assert.deepEqual(ids(disk(parent)), [later.id]);
  assert.equal(disk(parent).draft, "same");
  assert.deepEqual(ids(disk(lane)), [other.id]);
  assert.equal(disk(lane).draft, "same");
});

test("a refused steer keeps the complete image draft and releases its pending attachment", async t => {
  const { relay, session, upload, steer, disk } = fixture(t);
  const owner = session(), image = upload(owner, "first");
  owner.draft = "again";
  steer(owner, async () => { throw Object.assign(Error("not accepted"), { delivered: false }); });
  await assert.rejects(relay.steer(owner.id, { text: "again", expectedTurnId: "turn", clientRequestId: "one",
    attachments: [image.id] }), { deliveryState: "rejected" });
  assert.deepEqual(ids(disk(owner)), [image.id]);
  assert.equal(disk(owner).draft, "again");
  relay.removeAttachment(owner.id, image.id);
  assert.deepEqual(ids(disk(owner)), []);
});

test("an explicit recall of the same id while steer is in flight wins over the older ACK", async t => {
  const { relay, session, upload, steer, disk } = fixture(t);
  relay.canRunTask = () => false;
  const owner = session(), image = upload(owner, "again");
  const queued = relay.enqueueTask({ sessionId: owner.id, text: "queued", attachments: [image.id], keepDraft: true });
  let finish;
  steer(owner, () => new Promise(resolve => { finish = resolve; }));
  const pending = relay.steer(owner.id, { text: "sent", expectedTurnId: "turn", clientRequestId: "two",
    attachments: [image.id] });
  await relay.recallQueuedTaskAsync(queued.id, { sessionId: owner.id });
  finish({ turnId: "turn" });
  await pending;
  assert.equal(disk(owner).draft, "queued");
  assert.deepEqual(ids(disk(owner)), [image.id]);
});

test("stale recall hints cannot reattach another queued image, reference-only submissions keep the file recoverable", async t => {
  const { relay, session, upload, disk } = fixture(t);
  relay.canRunTask = () => false;
  const owner = session(), image = upload(owner, "prior");
  relay.enqueueTask({ sessionId: owner.id, text: "prior", clearDraft: true, attachments: [image.id] });
  const file = relay.addAttachment(owner.id, { name: "ref.txt", mime: "text/plain", data: Buffer.from("ref") });
  const queued = relay.enqueueTask({ sessionId: owner.id, text: "next", clearDraft: true,
    attachments: [], references: [{ id: file.id }, file.id] });
  assert.deepEqual(ids(owner), []);
  assert.deepEqual(relay.getTask(queued.id).input.attachments, [file.id]);
  await assert.rejects(relay.recallQueuedTaskAsync(queued.id, { sessionId: owner.id,
    draftAttachmentIds: [image.id] }), { statusCode: 409 });
  assert.equal(relay.getTask(queued.id).status, "queued");
  assert.deepEqual(ids(disk(owner)), []);
  const restored = await relay.recallQueuedTaskAsync(queued.id, { sessionId: owner.id });
  assert.deepEqual(restored.draft.references, [file.id]);
  assert.deepEqual(ids(disk(owner)), [file.id]);
  relay.enqueueTask({ sessionId: owner.id, text: "intentional reuse", clearDraft: true, attachments: [image.id] });
  assert.deepEqual(ids(disk(owner)), [file.id]);
});

test("known non-delivery restores the submitted image when the original input is empty", async t => {
  const { relay, session, upload, disk } = fixture(t, { failStartup: true });
  const owner = session(), image = upload(owner, "retry");
  await relay.send(owner.id, "retry", { attachments: [image.id] });
  const reply = owner.messages.at(-1);
  assert.equal(reply.status, "failed");
  assert.equal(reply.deliveryState, "not_delivered");
  assert.deepEqual(reply.recoverableDraft.attachments.map(a => a.id), [image.id]);
  assert.equal(disk(owner).draft, "retry");
  assert.deepEqual(ids(disk(owner)), [image.id]);
  assert.equal(disk(owner).draftAttachments[0].bytes, Buffer.from(png, "base64").length);
});

test("an old failure cannot repopulate the editor after another image was queued and consumed", async t => {
  let second;
  const { relay, session, upload, disk } = fixture(t, { failStartup: true, onStart() {
    relay.canRunTask = () => false;
    const next = upload(owner, "new");
    second = relay.enqueueTask({ sessionId: owner.id, text: "new", attachments: [next.id], clearDraft: true });
  } });
  const owner = session(), old = upload(owner, "old");
  await relay.send(owner.id, "old", { attachments: [old.id] });
  assert.equal(relay.getTask(second.id).status, "queued");
  assert.deepEqual(owner.messages.at(-1).recoverableDraft.attachments.map(a => a.id), [old.id]);
  assert.deepEqual(ids(disk(owner)), []);
});

test("manual ACK after restart consumes only the original pending files, never later uploads or the same id recalled again", async t => {
  const { relay, session, upload, steer, disk, restart } = fixture(t);
  relay.canRunTask = () => false;
  const owner = session(), sent = upload(owner, "sent"), reused = upload(owner, "reused");
  const queued = relay.enqueueTask({ sessionId: owner.id, text: "queued", attachments: [reused.id], keepDraft: true });
  steer(owner, async () => { throw Error("no receipt"); });
  await assert.rejects(relay.steer(owner.id, {
    text: "synthetic private input", expectedTurnId: "turn", clientRequestId: "manual", attachments: [sent.id, reused.id],
  }), { deliveryState: "unknown" });
  const later = upload(owner, "later");
  await relay.recallQueuedTaskAsync(queued.id, { sessionId: owner.id });
  assert.deepEqual(ids(disk(owner)), [sent.id, reused.id, later.id]);
  assert.doesNotMatch(JSON.stringify(disk(owner).steerDelivery), /synthetic private input/);
  const next = await restart();
  next.resolveSteerDelivery(owner.id, { requestId: "manual", confirmedByUser: true, resolution: "accepted" });
  next.addAttachment(owner.id, { name: "sent.png", data: png, mime: "image/png", clientRequestId: "sent" });
  assert.deepEqual(ids(disk(owner)), [reused.id, later.id]);
  assert.equal(disk(owner).draft, "queued");
  assert.equal(disk(owner).messages.some(m => m.steer), false);
});

test("group manual confirmation rolls parent and lane back together on write failure", async t => {
  const { relay, session, group, upload, steer, disk } = fixture(t);
  const space = group(), memberId = space.members[0].id;
  const parent = session({ spaceId: space.id, memberId });
  const lane = session({ spaceId: space.id, memberId, parentSessionId: parent.id });
  lane.groupLane = { parentSessionId: parent.id, memberId };
  parent.groupLanes = { [memberId]: lane.id };
  const sent = upload(parent, "sent");
  steer(lane, async () => { throw Error("no receipt"); }, memberId);
  await assert.rejects(relay.steer(parent.id, { laneSessionId: lane.id, memberId, text: "check",
    expectedTurnId: "turn", clientRequestId: "lost", attachments: [sent.id] }), { deliveryState: "unknown" });
  const resolve = () => relay.resolveSteerDelivery(parent.id,
    { requestId: "lost", resolution: "accepted", confirmedByUser: true });
  const save = relay.saveNow, rev = parent.rev;
  relay.saveNow = () => { throw Error("write refused"); };
  try { assert.throws(resolve, /write refused/); } finally { relay.saveNow = save; }
  assert.equal(parent.rev, rev);
  assert.deepEqual(ids(parent), [sent.id]);
  assert.equal(lane.steerDelivery.state, "unknown");
  resolve();
  assert.equal(upload(parent, "sent").id, sent.id);
  assert.deepEqual(ids(disk(parent)), []);
  assert.equal(disk(lane).steerDelivery.state, "accepted");
});
