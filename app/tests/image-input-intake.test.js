"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), os = require("node:os");
const http = require("node:http");
const { once } = require("node:events");
const { createRelay } = require("../lib/relay");
const { createMemoryVault } = require("../lib/model-sources");
const { createAppServer } = require("../lib/http");
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==";

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "mh-image-intake-"));
  const project = path.join(home, "project");
  fs.mkdirSync(project);
  const relay = createRelay({
    dataDir: path.join(home, "data"), libraryHome: home, resolveEngines: () => [],
    artifactTimer: false, schedules: { timer: false }, projectMenu: { timer: false },
    skillRoots: [], mcpSources: [], integrationEnv: {}, modelSourceVault: createMemoryVault(),
    nativeHistory: { home, roots: { codex: [], grok: [], claude: [], kimi: [], pi: [], dsh: [] } },
    git: { run: async () => ({ ok: false }) },
    harnessScanner: { peek: () => [], subscribe: () => () => {}, status: () => ({}), async close() {} },
    createGrok() { throw Error("No adapter may run during intake"); },
    createCodex() { throw Error("No adapter may run during intake"); },
  });
  t.after(async () => {
    await relay.close();
    assert.equal(path.dirname(home), path.resolve(os.tmpdir()));
    assert.match(path.basename(home), /^mh-image-intake-/);
    fs.rmSync(home, { recursive: true, force: true });
  });
  relay.canRunTask = () => false;
  relay.putConnection("antigravity", { name: "Synthetic ACP", protocol: "acp", command: "synthetic-never-run", enabled: true });
  const space = relay.createSpace({ name: "Test", mode: "free", folders: [project],
    members: ["A", "B"].map(name => ({ name, engine: "antigravity", executionMode: "full" })) }).space;
  const session = relay.createSession({ project, spaceId: space.id, engine: "antigravity", executionMode: "full" });
  const file = relay.addAttachment(session.id, { name: "test.png", mime: "image/png", data: PNG });
  const body = { sessionId: session.id, text: "inspect", attachments: [file.id], groupBroadcast: true,
    groupMembers: space.members.map(m => m.id) };
  const probes = [], reads = [];
  relay.registry.imageCapabilities = async (engine, opts) => {
    probes.push({ engine, ...opts });
    return { image: true, executionModes: ["full"] };
  };
  const read = relay.files.readImageForTransfer;
  relay.files.readImageForTransfer = (id, owner) => { reads.push(id); return read(id, owner); };
  return { relay, session, space, file, body, probes, reads, project };
}

test("group intake reuses the same negotiation and reads each physical image once through acceptance", async t => {
  const { relay, session, file, body, probes, reads } = fixture(t);
  const prepared = await relay.prepareImageInput(session.id, body);
  const receipt = relay.enqueueTask({ ...prepared, clearDraft: true });
  assert.equal(probes.length, 1);
  assert.equal(probes[0].sessionId, session.id);
  assert.equal(receipt.groupTaskIds.length, 2);
  const copied = receipt.groupTaskIds.map(id => {
    const task = relay.store.state.tasks[id];
    assert.equal(task.input.imageEvidence.ownerSessionId, task.sessionId);
    assert.equal(task.input.imageEvidence.images[0].sha256, relay.files.get(file.id).sha256);
    assert.equal(JSON.stringify(task).includes(PNG), false);
    return task.input.attachments[0];
  });
  assert.deepEqual(reads.sort(), [file.id, ...copied].sort());
  await relay.prepareImageInput(session.id, body);
  assert.equal(reads.filter(id => id === file.id).length, 2, "next request must verify bytes again");
});

function legacyLane({ relay, session, space, project }) {
  const memberId = space.members[1].id;
  const lane = relay.createSession({ project, spaceId: space.id, memberId, engine: "antigravity", executionMode: "full" });
  lane.nativeId = "agy-818";
  lane.groupLane = { memberId, parentSessionId: session.id };
  session.groupLanes = { [memberId]: lane.id };
  return { lane, memberId };
}

test("a member using a legacy wire cannot borrow native capability from the first lane", async t => {
  const f = fixture(t), { relay, session, body, probes } = f;
  const { lane, memberId } = legacyLane(f);
  const check = relay.registry.imageCapabilities;
  relay.registry.imageCapabilities = async (engine, opts) => ({
    ...await check(engine, opts), image: opts.nativeId !== "agy-818",
  });
  const prepared = await relay.prepareImageInput(session.id, body);
  assert.deepEqual(probes.map(p => [p.sessionId, p.nativeId || null]), [[session.id, null], [lane.id, "agy-818"]]);
  const copied = relay.copyImageAttachments({ sourceSessionId: session.id, targetSessionId: lane.id,
    attachmentIds: body.attachments, sourcePrepared: prepared });
  assert.equal(relay.rebindGroupLaneImageInput(prepared, lane.id, { text: "inspect", memberId, attachments: copied.ids }), null);
});

test("live lanes with different native sessions keep independent same-wire declarations", async t => {
  const f = fixture(t), { relay, session, space, body, probes } = f;
  const { lane, memberId } = legacyLane(f);
  lane.nativeId = "native-second";
  session.groupParentMemberId = space.members[0].id;
  session.nativeId = "native-first";
  const check = relay.registry.imageCapabilities;
  relay.registry.imageCapabilities = async (engine, opts) => ({
    ...await check(engine, opts), image: opts.nativeId === "native-first",
  });
  const prepared = await relay.prepareImageInput(session.id, body);
  assert.deepEqual(probes.map(p => p.nativeId), ["native-first", "native-second"]);
  const copied = relay.copyImageAttachments({ sourceSessionId: session.id, targetSessionId: lane.id,
    attachmentIds: body.attachments, sourcePrepared: prepared });
  assert.equal(relay.rebindGroupLaneImageInput(prepared, lane.id, { text: "inspect", memberId, attachments: copied.ids }), null);
});

test("workflow pins retain digests but no cache across later step admissions", async t => {
  const { relay, session, space, file, reads } = fixture(t);
  const imageReads = new Map();
  const input = { text: "inspect", memberId: space.members[0].id, attachments: [file.id] };
  const prepared = await relay.prepareImageInput(session.id, input, { workflow: true, imageReads });
  relay.rebindImageInput(prepared, session.id, prepared);
  assert.deepEqual(reads, [file.id]);
  imageReads.clear();
  for (let step = 1; step <= 2; step++) {
    const rebound = relay.rebindImageInput(prepared, session.id, input);
    relay.assertImageInputIntake(session.id, rebound);
    assert.equal(reads.length, 1 + step);
    assert.equal(imageReads.size, 0);
  }
});

test("a failed secondary wire probe preserves the group draft and cannot become a partial send", async t => {
  const f = fixture(t), { relay, session, file, body } = f;
  const { lane } = legacyLane(f);
  relay.registry.imageCapabilities = async (engine, opts) => {
    if (opts.nativeId === "agy-818") throw Object.assign(Error("probe failed"), {code: "MODEL_DISCOVERY_CLEANUP_FAILED"});
    return { image: true };
  };
  await assert.rejects(relay.prepareImageInput(session.id, body), {code: "MODEL_DISCOVERY_CLEANUP_FAILED"});
  assert.equal(session.draftAttachments[0].id, file.id);
  assert.equal(lane.messages.length, 0);
  assert.equal(Object.keys(relay.store.state.tasks).length, 0);
});

test("an equal-length atomic replacement during negotiation invalidates the read cache", async t => {
  const { relay, session, file, body, reads } = fixture(t);
  const target = relay.files.absPath(file.id);
  relay.registry.imageCapabilities = async () => {
    const changed = Buffer.from(PNG, "base64"); changed[changed.length - 1] ^= 1;
    fs.writeFileSync(target + ".replacement", changed);
    fs.renameSync(target + ".replacement", target);
    return { image: true };
  };
  await assert.rejects(relay.prepareImageInput(session.id, body), { statusCode: 409 });
  assert.equal(reads.length, 2);
  assert.equal(session.draftAttachments[0].id, file.id);
  assert.equal(Object.keys(relay.store.state.tasks).length, 0);
});

test("changing the file owner never reuses the previous request's evidence", async t => {
  const { relay, session, file, body } = fixture(t);
  const prepared = await relay.prepareImageInput(session.id, body);
  relay.files.get(file.id).sessionId = "not-owner";
  assert.throws(() => relay.assertImageInputIntake(session.id, prepared), /归属/);
});

test("disconnect during final attachment buffering cannot enqueue from any HTTP intake route", { timeout: 15000 }, async t => {
  const { relay, session, file, body, project } = fixture(t);
  const server = createAppServer({ relay, port: 0, publicDir: project });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const port = server.address().port;
  let accepted = 0;
  relay.enqueueTask = () => { accepted++; throw Error("unexpected late enqueue"); };
  for (const route of ["/api/tasks", "/api/sessions/" + session.id + "/tasks", "/api/sessions/" + session.id + "/messages"]) {
    const started = Promise.withResolvers(), release = Promise.withResolvers();
    relay.prepareAttachmentBuffers = async (_id, submitted) => { started.resolve(); await release.promise; return submitted; };
    const closed = new Promise(resolve => server.once("request", (_, res) => res.once("close", resolve)));
    const req = http.request({ hostname: "127.0.0.1", port, path: route, method: "POST",
      headers: { origin: "http://127.0.0.1:" + port, "content-type": "application/json" } });
    req.once("error", err => { if (!req.destroyed) started.reject(err); });
    req.once("response", res => { res.resume(); started.reject(Error("unexpected HTTP " + res.statusCode)); });
    req.end(JSON.stringify({ ...body, async: true }));
    await started.promise;
    req.destroy();
    await closed;
    release.resolve();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(accepted, 0, route);
    assert.equal(session.draftAttachments[0].id, file.id);
  }
});
