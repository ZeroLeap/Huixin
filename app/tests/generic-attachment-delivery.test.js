"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const cp = require("node:child_process");
for (const key of ["spawn", "spawnSync", "fork", "exec", "execSync", "execFile", "execFileSync"]) {
  cp[key] = () => { throw Error("unexpected native process"); };
}
globalThis.fetch = () => { throw Error("unexpected network call"); };
const { createRelay } = require("../lib/relay");
const { createMemoryVault } = require("../lib/model-sources");
const { createAttachmentStore } = require("../lib/attachments");
const { waitUntil } = require("./helpers");

const pdf = Buffer.concat([Buffer.from("%PDF-1.7\n%"), Buffer.from([255, 0, 1]), Buffer.from("PDF_PRIVATE_BYTES\n%%EOF")]);
const gbk = Buffer.concat([Buffer.from([0xd6, 0xd0, 0xce, 0xc4]), Buffer.from(",GBK_PRIVATE_BYTES\n")]);
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==", "base64");
const ids = entries => entries.map(file => file.id);

function fixture(t, { failStartup = false } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "mh-generic-delivery-"));
  const project = path.join(home, "project"), dataDir = path.join(home, "local files");
  fs.mkdirSync(project);
  const calls = [], vault = createMemoryVault();
  vault.get = () => { throw Error("unexpected credential lookup"); };
  const model = { id: "text-only", input: ["text"] };
  const source = { id: "fixture", revision: 1, api: "openai-completions", models: [model], baseUrl: "https://example.invalid" };
  let serial = 0;
  const adapter = () => ({
    async start() { if (failStartup) throw Error("synthetic boot failure"); },
    async initialize() {},
    async close() { return { cleanupVerified: true, processExitConfirmed: true }; },
    async threadStart() { return { thread: { id: "thread-" + ++serial } }; },
    async runTurn(p) {
      calls.push(p);
      return { status: "completed", completed: { status: "completed" }, text: "done", turnId: "turn-" + serial };
    },
    async sessionNew() { return { sessionId: "session-" + ++serial }; },
    pickAuthMethod() { return null; },
    async setEffort() {},
    async sessionPrompt(p) { calls.push(p); return { status: "completed", stopReason: "end_turn", text: "done" }; },
  });
  const relay = createRelay({
    dataDir, libraryHome: home, skillRoots: [], mcpSources: [], integrationEnv: {}, modelSourceVault: vault,
    nativeHistory: { home, roots: { codex: [], grok: [], claude: [], kimi: [], kimi2: [], pi: [], dsh: [], antigravity: [] } },
    resolveEngines: () => [], artifactTimer: false, schedules: { timer: false }, projectMenu: { timer: false },
    git: { run: async () => ({ ok: false }) },
    harnessScanner: { peek: () => [], subscribe: () => () => {}, status: () => ({}), async close() {} },
    modelSources: { get: () => source, resolve: async () => ({ ...source, apiKey: "synthetic" }) },
    createCodex: adapter,
    createGrok: () => ({ ...adapter(), initializeResult: { agentCapabilities: { promptCapabilities: { embeddedContext: true } } } }),
    createPi: () => ({ ...adapter(), model, capabilities: { image: false } }),
  });
  relay.store.state.settings.autoCollectArtifacts = false;
  const readText = relay.files.readText;
  const reads = [];
  relay.files.readText = id => { reads.push(relay.files.get(id)?.kind); return readText(id); };
  t.after(async () => {
    await relay.close();
    assert.equal(path.dirname(path.resolve(home)), path.resolve(os.tmpdir()));
    assert.match(path.basename(home), /^mh-generic-delivery-/);
    fs.rmSync(home, { recursive: true, force: true });
    assert.ok(reads.every(kind => kind === "text"), "binary attachments reached readText");
  });
  const session = (engine = "codex", extra = {}) => relay.createSession({ project, engine, ...extra,
    ...(engine === "pi" ? { model: model.id, sourceConnectionId: source.id } : {}) });
  const upload = (owner, name = "发票.pdf", mime = "application/pdf", data = pdf) =>
    relay.addAttachment(owner.id, { name, mime, data: data.toString("base64") });
  const group = () => {
    const space = relay.createSpace({ name: "team", mode: "free", folders: [project],
      members: ["A", "B"].map(name => ({ name, engine: "codex", executionMode: "project" })) }).space;
    return session("codex", { spaceId: space.id });
  };
  return { relay, calls, dataDir, group, reads, session, upload };
}

function assertFileDelivery(relay, call, meta, bytes) {
  const diskPath = relay.files.absPath(meta.id);
  assert.ok(path.isAbsolute(diskPath));
  assert.equal(path.dirname(diskPath), relay.files.dir);
  assert.equal(path.extname(diskPath), path.extname(meta.name));
  assert.deepEqual(fs.readFileSync(diskPath), bytes);
  const blocks = call.input || call.prompt || [{ type: "text", text: call.text }];
  const prompt = blocks.filter(item => item.type === "text").map(item => item.text).join("\n");
  const records = prompt.split("\n").filter(line => line.startsWith("{") && line.includes('"absPath"')).map(line => JSON.parse(line));
  assert.deepEqual(records.filter(item => item.absPath === diskPath),
    [{ name: meta.name, mime: meta.mime, bytes: bytes.length, absPath: diskPath }]);
  const wire = JSON.stringify(blocks);
  assert.ok(!wire.includes("PRIVATE_BYTES"));
  assert.ok(!wire.includes(bytes.toString("base64")));
}

function assertPublicHistory(relay, session) {
  const history = JSON.stringify(session.messages);
  assert.ok(!history.includes(JSON.stringify(relay.files.dir).slice(1, -1)));
  assert.doesNotMatch(history, /PRIVATE_BYTES|"absPath"/);
  for (const bytes of [pdf, gbk]) assert.ok(!history.includes(bytes.toString("base64")));
}

for (const engine of ["codex", "grok", "pi"]) {
  test(engine + " sends PDF and non-UTF-8 CSV as local file references, never binary prompt content", async t => {
    const { relay, session, upload, calls } = fixture(t);
    const s = session(engine), doc = upload(s), csv = upload(s, "账单.csv", "text/csv", gbk);
    assert.deepEqual([doc.kind, csv.kind], ["file", "file"]);
    assert.equal(doc.mime, "application/pdf");
    await relay.send(s.id, "inspect files", { attachments: [doc.id, csv.id] });
    assert.equal(s.messages.at(-1).status, "completed", s.messages.at(-1).error);
    assert.equal(calls.length, 1);
    assertFileDelivery(relay, calls[0], doc, pdf);
    assertFileDelivery(relay, calls[0], csv, gbk);
    assert.deepEqual(ids(s.messages.find(m => m.role === "user").attachments), [doc.id, csv.id]);
    assert.deepEqual(s.draftAttachments, []);
    assertPublicHistory(relay, s);
  });
}

test("an unseen document keeps its metadata on a later engine switch", async t => {
  const { relay, session, upload, calls } = fixture(t);
  const s = session(), doc = upload(s);
  await relay.send(s.id, "read", { attachments: [doc.id] });
  await relay.send(s.id, "continue", { engine: "grok", attachments: [], shareContext: true });
  assert.equal(s.messages.at(-1).status, "completed", s.messages.at(-1).error);
  assert.equal(calls.length, 2);
  assertFileDelivery(relay, calls[1], doc, pdf);
  assertPublicHistory(relay, s);
});

test("a missing document blocks an explicit submission but not a later engine switch with a new file", async t => {
  const { relay, session, upload, calls } = fixture(t);
  const s = session(), old = upload(s);
  await relay.send(s.id, "first", { attachments: [old.id] });
  const original = relay.files.absPath(old.id);
  fs.renameSync(original, original + ".absent");
  const fresh = upload(s, "fresh.pdf");
  await relay.send(s.id, "switch", { engine: "grok", attachments: [fresh.id], shareContext: true });
  assert.equal(calls.length, 2);
  assertFileDelivery(relay, calls[1], fresh, pdf);
  assert.deepEqual(s.messages.at(-1).contextTransfer.omittedFiles, [{ id: old.id, name: old.name, reason: "file_unavailable" }]);
  assert.equal(s.messages.at(-1).contextTransfer.truncated, true);
  assert.ok(!JSON.stringify(calls[1].prompt).includes(old.id + ".pdf"));
  await relay.send(s.id, "explicit", { attachments: [old.id] });
  assert.equal(calls.length, 2);
  assert.equal(s.messages.at(-1).deliveryState, "not_delivered");
});

test("historical file references can only consume the remaining attachment slots, newest first", async t => {
  const { relay, session, upload, calls } = fixture(t);
  const s = session(), older = upload(s, "older.pdf"), newer = upload(s, "newer.pdf");
  await relay.send(s.id, "first", { attachments: [older.id, newer.id] });
  const fresh = Array.from({length: 11}, (_, i) => upload(s, "current-" + i + ".pdf"));
  await relay.send(s.id, "switch", { engine: "grok", attachments: ids(fresh), shareContext: true });
  assert.equal(calls.length, 2);
  assertFileDelivery(relay, calls[1], newer, pdf);
  assert.deepEqual(s.messages.at(-1).contextTransfer.omittedFiles, [{ id: older.id, name: older.name, reason: "file_limit" }]);
  assert.ok(!JSON.stringify(calls[1].prompt).includes(older.id + ".pdf"));
  assertPublicHistory(relay, s);
});

test("project Office references use a frozen snapshot and never disclose the source path in the model input", async t => {
  const { relay, session, calls } = fixture(t);
  const s = session(), source = path.join(s.project, "report.docx");
  const bytes = Buffer.from("PK\u0003\u0004\u0000DOCX_PRIVATE_BYTES");
  fs.writeFileSync(source, bytes);
  const ref = relay.addReference(s.id, { path: "report.docx" });
  assert.equal(ref.kind, "file");
  assert.equal(ref.sourcePath, "report.docx");
  fs.writeFileSync(source, "new contents");
  await relay.send(s.id, "read", { attachments: [], references: [ref.id] });
  assert.equal(calls.length, 1);
  assertFileDelivery(relay, calls[0], ref, bytes);
  assert.ok(!JSON.stringify(calls[0].input).includes(JSON.stringify(source).slice(1, -1)));
  assertPublicHistory(relay, s);
});

test("large UTF-8 CSV survives index reload and is passed by path instead of inflating the prompt", async t => {
  const { relay, session, upload, calls, reads, dataDir } = fixture(t);
  const s = session(), bytes = Buffer.alloc(4 * 1024 * 1024 + 1, "a");
  bytes.write("CSV_PRIVATE_BYTES,42\n");
  const file = upload(s, "large.csv", "text/csv", bytes);
  const reopened = createAttachmentStore(dataDir);
  assert.equal(reopened.absPath(file.id), relay.files.absPath(file.id));
  assert.deepEqual(reopened.readBuffer(file.id), bytes);
  await relay.send(s.id, "read", { attachments: [file.id] });
  assert.equal(s.messages.at(-1).status, "completed", s.messages.at(-1).error);
  await relay.send(s.id, "continue", { engine: "grok", attachments: [], shareContext: true });
  assert.equal(s.messages.at(-1).status, "completed", s.messages.at(-1).error);
  assert.deepEqual(reads, []);
  assert.equal(calls.length, 2);
  for (const call of calls) assertFileDelivery(relay, call, file, bytes);
  assertPublicHistory(relay, s);
});

test("a queued mixed batch delivers >8 files, keeps native images and inline text, and deduplicates references", async t => {
  const { relay, session, upload, calls } = fixture(t);
  const s = session(), docs = Array.from({ length: 10 }, (_, i) => upload(s, "invoice-" + i + ".pdf"));
  const text = upload(s, "ok.csv", "text/csv", Buffer.from("INLINE_CSV,42\n"));
  const img = upload(s, "sample.png", "image/png", png);
  const selected = ids([...docs, text, img]);
  const task = relay.enqueueTask({ sessionId: s.id, text: "read", attachments: selected, references: [docs[0].id], clearDraft: true });
  assert.deepEqual(s.draftAttachments, []);
  await waitUntil(() => !["queued", "starting", "running"].includes(relay.getTask(task.id).status), 5000);
  assert.equal(relay.getTask(task.id).status, "completed", relay.getTask(task.id).error);
  assert.equal(calls.length, 1);
  for (const doc of docs) assertFileDelivery(relay, calls[0], doc, pdf);
  assert.equal(calls[0].input.filter(b => b.type === "localImage").length, 1);
  assert.ok(calls[0].input.some(b => b.text?.includes("INLINE_CSV")));
  assert.deepEqual(ids(s.messages.find(m => m.role === "user").attachments), selected);
  assertPublicHistory(relay, s);
});

test("merging an older same-session reference into a full draft cannot exceed the per-turn limit", async t => {
  const { relay, session, upload, calls } = fixture(t);
  const s = session();
  const older = relay.files.add({ sessionId: s.id, name: "earlier.pdf", mime: "application/pdf", data: pdf });
  const attachments = ids(Array.from({ length: 12 }, (_, i) => upload(s, "item-" + i + ".pdf")));
  const selection = { attachments, references: [older.id] };
  await assert.rejects(relay.send(s.id, "read", selection), { statusCode: 400 });
  assert.throws(() => relay.enqueueTask({ sessionId: s.id, text: "read", ...selection }), { statusCode: 400 });
  assert.deepEqual(ids(s.draftAttachments), attachments);
  assert.equal(Object.keys(relay.store.state.tasks).length, 0);
  assert.equal(calls.length, 0);
});

test("a recalled group submission preserves binary file kinds and sends only the restored copies", async t => {
  const { relay, group, upload, calls } = fixture(t);
  const parent = group();
  const heic = Buffer.from("00000018667479706865696300000000686569636d696631", "hex");
  const docs = [upload(parent), upload(parent, "photo.heic", "image/heic", heic),
    upload(parent, "report.csv", "text/csv", gbk)];
  const memberId = relay.store.state.spaces[parent.spaceId].members[0].id;
  const body = { sessionId: parent.id, memberId, text: "review", attachments: ids(docs), clearDraft: true };
  const canRun = relay.canRunTask;
  relay.canRunTask = () => false;
  const first = relay.enqueueTask(await relay.prepareAttachmentBuffers(parent.id, body));
  const restored = await relay.recallQueuedTaskAsync(first.id, { sessionId: parent.id });
  assert.deepEqual(restored.draft.attachments.map(f => f.kind), ["file", "file", "file"]);
  assert.equal(relay.getTask(first.id).status, "cancelled");
  relay.canRunTask = canRun;
  const second = relay.enqueueTask(await relay.prepareAttachmentBuffers(parent.id,
    { ...body, attachments: ids(restored.draft.attachments) }));
  await waitUntil(() => relay.getTask(second.id).status === "completed", 5000);
  assert.equal(calls.length, 1);
  assert.ok(calls[0].input.every(part => part.type !== "localImage"));
  const copies = relay.store.state.tasks[second.id].input.attachments;
  assert.equal(copies.length, 3);
  [pdf, heic, gbk].forEach((data, i) => assertFileDelivery(relay, calls[0], relay.files.get(copies[i]), data));
});

test("large group files survive copy and recall without loading an entire attachment", async t => {
  const { Readable } = require("node:stream");
  const { relay, group } = fixture(t);
  const parent = group(), files = relay.files;
  const chunk = Buffer.alloc(1024 * 1024, 0x65);
  const input = Readable.from([...Array(25).fill(chunk), Buffer.from("\n")]);
  const original = await relay.addAttachmentStream(parent.id, {
    name: "notes.txt", mime: "text/plain", bytes: 25 * chunk.length + 1, clientRequestId: "group-stream",
  }, input);
  assert.equal(original.kind, "text");
  const sha = files.get(original.id).sha256;
  files.readBuffer = files.readBufferAsync = () => assert.fail("unexpected whole-file read");
  const memberId = relay.store.state.spaces[parent.spaceId].members[0].id;
  const body = { sessionId: parent.id, memberId, text: "review", attachments: [original.id], clearDraft: true };
  relay.canRunTask = () => false;
  let release;
  const scope = { onClose: fn => { release = fn; } };
  const prepared = await relay.prepareAttachmentBuffers(parent.id, body, scope);
  assert.equal(fs.readdirSync(files.dir).length, 2);
  assert.equal(Object.keys(files.index).length, 1);
  const syncCopy = t.mock.method(fs, "copyFileSync", () => assert.fail("blocking copy during admission"));
  const first = relay.enqueueTask(prepared);
  syncCopy.mock.restore();
  release();
  const task = relay.store.state.tasks[first.id], copy = task.input.attachments[0];
  assert.notEqual(copy, original.id);
  assert.equal(files.get(copy).sessionId, task.sessionId);
  assert.equal((await files.verifyAsync(copy)).rec.sha256, sha);
  // Old queued tasks without a re-use binding must restore a new owned copy.
  delete task.recallAttachmentBindings;
  const restored = await relay.recallQueuedTaskAsync(first.id, { sessionId: parent.id });
  const draft = restored.draft.attachments[0];
  assert.notEqual(draft.id, copy);
  assert.notEqual(draft.id, original.id);
  assert.equal(files.get(draft.id).sessionId, parent.id);
  assert.equal((await files.verifyAsync(draft.id)).rec.sha256, sha);
  assert.equal(relay.getTask(first.id).status, "cancelled");
  const token = files.readForCopy(copy);
  assert.throws(() => files.add({ sessionId: parent.id, name: original.name, mime: original.mime, data: { ...token } }), /编码/);
  fs.truncateSync(files.absPath(copy), 1);
  assert.throws(() => files.add({ sessionId: parent.id, name: original.name, mime: original.mime, data: token }), { statusCode: 409 });
});

test("large group broadcast releases every unclaimed copy on cancellation or partial failure", async t => {
  const { Readable } = require("node:stream");
  const { relay, group } = fixture(t), parent = group(), files = relay.files;
  const block = Buffer.alloc(1024 * 1024);
  const doc = await relay.addAttachmentStream(parent.id, {
    name: "file.pdf", mime: "application/pdf", bytes: block.length * 26, clientRequestId: "fanout",
  }, Readable.from(Array(26).fill(block)));
  const body = { sessionId: parent.id, groupBroadcast: true, text: "review", attachments: [doc.id] };
  let release;
  const scope = { onClose: fn => { release = fn; } };
  await relay.prepareAttachmentBuffers(parent.id, body, scope);
  assert.equal(fs.readdirSync(files.dir).length, 3);
  release();
  assert.equal(fs.readdirSync(files.dir).length, 1);
  const copy = fs.promises.copyFile;
  let attempts = 0;
  t.mock.method(fs.promises, "copyFile", async (...args) => {
    if (++attempts === 2) throw Error("synthetic disk full");
    return copy(...args);
  });
  await assert.rejects(relay.prepareAttachmentBuffers(parent.id, body, scope), /synthetic disk full/);
  assert.equal(fs.readdirSync(files.dir).length, 1);
  assert.deepEqual(Object.keys(files.index), [doc.id]);
  assert.deepEqual(parent.draftAttachments, [doc]);
});

test("group fanout copies a binary document into each recipient's own lane", async t => {
  const { relay, group, upload, calls } = fixture(t);
  const parent = group(), doc = upload(parent);
  const body = { sessionId: parent.id, groupBroadcast: true, text: "review", attachments: [doc.id] };
  const task = relay.enqueueTask(await relay.prepareAttachmentBuffers(parent.id, body));
  assert.equal(task.groupTaskIds.length, 2);
  await waitUntil(() => task.groupTaskIds.every(id => !["queued", "starting", "running"].includes(relay.getTask(id).status)), 5000);
  for (const id of task.groupTaskIds) assert.equal(relay.getTask(id).status, "completed", relay.getTask(id).error);
  assert.equal(calls.length, 2);
  const laneFiles = task.groupTaskIds.map(id => {
    const laneTask = relay.store.state.tasks[id];
    const copy = relay.files.get(laneTask.input.attachments[0]);
    assert.equal(copy.sessionId, laneTask.sessionId);
    assert.equal(copy.kind, "file");
    const lane = relay.getSession(laneTask.sessionId);
    assertPublicHistory(relay, lane);
    const call = calls.find(p => p.threadId === lane.nativeId);
    assert.ok(call);
    assertFileDelivery(relay, call, copy, pdf);
    return copy.id;
  });
  assert.equal(new Set(laneFiles).size, 2);
  assertPublicHistory(relay, parent);
});

for (const failure of ["missing source", "second lane copy failed"]) {
  test("group admission preserves the draft and commits no partial tasks or copies on " + failure, async t => {
    const { relay, group, upload, calls } = fixture(t);
    const parent = group(), doc = upload(parent), files = relay.files;
    const body = { sessionId: parent.id, text: "review", groupBroadcast: true, attachments: [doc.id], clearDraft: true };
    const submit = async () => relay.enqueueTask(await relay.prepareAttachmentBuffers(parent.id, body));
    relay.canRunTask = () => false;
    if (failure === "missing source") {
      const original = files.absPath(doc.id);
      assert.equal(path.dirname(original), files.dir);
      fs.renameSync(original, original + ".absent");
      await assert.rejects(submit, e => e.statusCode === 400 || e.statusCode === 409);
    } else {
      const before = fs.readdirSync(files.dir);
      let attempts = 0;
      const add = files.add;
      files.add = (...args) => {
        if (++attempts === 2) throw Error("second lane copy failed");
        return add(...args);
      };
      await assert.rejects(submit, /second lane copy failed/);
      assert.equal(attempts, 2);
      assert.deepEqual(fs.readdirSync(files.dir), before);
      assert.deepEqual(files.readBuffer(doc.id), pdf);
    }
    assert.deepEqual(Object.keys(files.index), [doc.id]);
    assert.deepEqual(ids(parent.draftAttachments), [doc.id]);
    assert.equal(parent.messages.length, 0);
    assert.equal(Object.keys(relay.store.state.tasks).length, 0);
    assert.equal(calls.length, 0);
  });
}

function steeringFixture(t, { rejectFirst = false } = {}) {
  const { relay, session, upload, calls } = fixture(t);
  const s = session(), doc = upload(s);
  const request = { text: "update", attachments: [doc.id], expectedTurnId: "turn", clientRequestId: "attempt" };
  s.busy = true;
  const job = { sessionId: s.id, engine: "codex", protocol: "codex", nativeId: "thread", turnId: "turn",
    consumeEvents: true, pendingApprovals: new Map(), adapter: { canSteer: true, async turnSteer(p) {
      calls.push(p);
      if (rejectFirst && calls.length === 1) throw Object.assign(Error("refused"), { delivered: false });
      return { turnId: "turn" };
    } } };
  relay.jobs.set(s.id, job);
  return { relay, calls, s, doc, request, job, stop() { relay.jobs.delete(s.id); s.busy = false; } };
}

test("rejected steering leaves the file staged and retry delivers it only once", async t => {
  const { relay, calls, s, doc, request, stop } = steeringFixture(t, { rejectFirst: true });
  try {
    await assert.rejects(relay.steer(s.id, request), { deliveryState: "rejected" });
    assert.deepEqual(ids(s.draftAttachments), [doc.id]);
    const retry = { ...request, clientRequestId: "retry" };
    const accepted = await relay.steer(s.id, retry);
    relay.files.readBufferAsync = async () => null; // ACK replay must not depend on disk availability.
    const replay = await relay.steer(s.id, retry);
    assert.equal(replay.delivery.state, "accepted");
    assert.equal(replay.message.id, accepted.message.id);
    assert.equal(calls.length, 2);
    assertFileDelivery(relay, calls[1], doc, pdf);
    assert.deepEqual(s.draftAttachments, []);
    assertPublicHistory(relay, s);
  } finally { stop(); }
});

test("a turn replaced during file verification cannot receive the old steer or consume the draft", async t => {
  const { relay, calls, s, doc, request, job, stop } = steeringFixture(t);
  try {
    const read = relay.files.readBufferAsync;
    relay.files.readBufferAsync = async id => {
      const bytes = await read(id);
      relay.jobs.set(s.id, { ...job, turnId: "other" });
      return bytes;
    };
    await assert.rejects(relay.steer(s.id, request), { deliveryState: "rejected" });
    assert.equal(calls.length, 0);
    assert.deepEqual(ids(s.draftAttachments), [doc.id]);
  } finally { stop(); }
});

test("foreign files cannot be submitted, and queue recall restores only the owner's original files", async t => {
  const { relay, session, upload, calls } = fixture(t);
  const s = session(), other = session(), doc = upload(s);
  await assert.rejects(relay.send(other.id, "foreign", { attachments: [doc.id] }), { statusCode: 400 });
  assert.throws(() => relay.enqueueTask({ sessionId: other.id, text: "foreign", references: [doc.id] }), { statusCode: 400 });
  relay.canRunTask = () => false;
  const queued = relay.enqueueTask({ sessionId: s.id, text: "queued", attachments: [doc.id], clearDraft: true });
  const later = upload(s, "later.csv", "text/csv", gbk);
  const recall = () => relay.recallQueuedTaskAsync(queued.id, { sessionId: s.id, draftAttachmentIds: [later.id] });
  const restored = await recall();
  assert.equal(relay.getTask(queued.id).status, "cancelled");
  assert.deepEqual(ids(restored.draft.attachments), [doc.id]);
  assert.equal(restored.draft.attachments[0].kind, "file");
  assert.deepEqual((await recall()).draft, restored.draft);
  assert.deepEqual(ids(s.draftAttachments), [later.id, doc.id]);
  assert.deepEqual(relay.files.readBuffer(doc.id), pdf);
  assert.equal(calls.length, 0);
});

test("failed native startup keeps the complete binary attachment available for retry", async t => {
  const { relay, session, upload, calls } = fixture(t, { failStartup: true });
  const s = session(), doc = upload(s);
  await relay.send(s.id, "retry", { attachments: [doc.id] });
  const reply = s.messages.at(-1);
  assert.equal(reply.status, "failed");
  assert.equal(reply.deliveryState, "not_delivered");
  assert.deepEqual(ids(reply.recoverableDraft.attachments), [doc.id]);
  assert.deepEqual(ids(s.draftAttachments), [doc.id]);
  assert.deepEqual(relay.files.readBuffer(doc.id), pdf);
  assertPublicHistory(relay, s);
  assert.equal(calls.length, 0);
});
