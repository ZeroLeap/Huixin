"use strict";

// Only synthetic projects, memory ACP JSON-RPC and generated PNG bytes.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const childProcess = require("node:child_process");
for (const name of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]) {
  childProcess[name] = () => { throw Error("WORKFLOW_IMAGE_NO_REAL_PROCESS:" + name); };
}
globalThis.fetch = () => { throw Error("WORKFLOW_IMAGE_NO_EXTERNAL_FETCH"); };
const { createRelay } = require("../lib/relay");
const { createMemoryVault } = require("../lib/model-sources");
const { GrokAcpAdapter } = require("../../probes/adapters/grok-acp");
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==";
const TRUE = { promptCapabilities: { image: true } };

function fixture(t, capabilities = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mh-workflow-image-")), project = path.join(root, "project");
  fs.mkdirSync(project);
  const home = path.join(root, "empty-home"), transports = [];
  const vault = createMemoryVault();
  vault.get = () => { throw Error("WORKFLOW_IMAGE_NO_CREDENTIAL_READ"); };
  const scanner = { peek: () => [], scanHarnessesAsync: async () => [], subscribe: () => () => {},
    status: () => ({ scanning: false }), readLocalAuthAsync: async () => ({ status: "unknown" }), async close() {} };
  const relay = createRelay({ dataDir: path.join(root, "data"), artifactTimer: false, schedules: { timer: false },
    projectMenu: { timer: false }, harnessScanner: scanner, libraryHome: home, skillRoots: [], mcpSources: [], integrationEnv: {}, modelSourceVault: vault,
    resolveEngines: () => ["claude", "kimi"].map(id => ({ id, name: id, found: true, protocol: "acp", versionText: "synthetic" })),
    nativeHistory: { home, roots: { codex: [], grok: [], claude: [], kimi: [], kimi2: [], pi: [], dsh: [] } },
    git: { run: async () => ({ ok: false, stderr: "synthetic" }) }, createCodex() { throw Error("UNEXPECTED_CODEX"); },
    createGrok(options) {
      const adapter = new GrokAcpAdapter({ ...options, fake: true, command: "synthetic-never-executed" });
      const row = { engine: options.engineId, metadataOnly: Boolean(options.metadataOnly), requests: [] };
      transports.push(row);
      const start = adapter.start.bind(adapter);
      adapter.start = async () => {
        await start();
        const write = adapter.client.proc.stdin.write;
        adapter.client.proc.stdin.write = function (line) {
          const result = write.call(this, line), request = JSON.parse(line);
          if (request.id != null && request.method) {
            row.requests.push(request);
            let response;
            if (request.method === "initialize") {
              capabilities.onInitialize?.(options, relay);
              response = { protocolVersion: 1, agentCapabilities: capabilities[options.engineId] || TRUE, authMethods: [] };
            }
            else if (request.method === "session/new") response = { sessionId: "synthetic-" + transports.indexOf(row) };
            else if (request.method === "session/load") response = {};
            else if (request.method === "session/prompt") response = { stopReason: "end_turn" };
            else throw Error("UNEXPECTED_SYNTHETIC_RPC:" + request.method);
            queueMicrotask(() => adapter.client.ingestLine(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: response })));
          }
          return result;
        };
      };
      return adapter;
    },
  });
  relay.patchSettings({ autoCollectArtifacts: false, executionMode: "read-only", maxConcurrentTasks: 2 });
  for (const engine of ["claude", "kimi"]) relay.putConnection(engine, { name: "Synthetic " + engine, protocol: "acp", command: "synthetic-never-executed", enabled: true });
  const parent = relay.createSession({ project, engine: "claude", executionMode: "read-only" });
  const image = relay.addAttachment(parent.id, { name: "synthetic.png", mime: "image/png", data: PNG });
  t.after(async () => {
    await relay.close();
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
    assert.match(path.basename(root), /^mh-workflow-image-/);
    fs.rmSync(root, { recursive: true, force: true });
  });
  const body = () => ({ sessionId: parent.id, goal: "Synthetic image workflow", autoStart: true, attachments: [image.id],
    steps: ["claude", "kimi"].map(engine => ({ engine, text: "Inspect the explicit pixel", group: "parallel", executionMode: "read-only" })) });
  return { relay, parent, image, body, transports };
}
async function settle(relay, id) {
  for (let i = 0; i < 100; i++) {
    await new Promise(resolve => setImmediate(resolve));
    if (["completed", "paused", "failed"].includes(relay.getWorkflow(id).status)) return;
  }
  assert.fail("Synthetic workflow did not settle");
}

test("workflow checks all ACP targets before creating children and transfers exact owner-bound explicit images", async t => {
  const f = fixture(t);
  const input = await f.relay.prepareWorkflowImageInput(f.body());
  assert.equal(f.transports.length, 2);
  assert.ok(f.transports.every(row => row.metadataOnly && row.requests.every(request => request.method === "initialize")));
  const created = f.relay.createWorkflow(input);
  await settle(f.relay, created.id);
  const wf = f.relay.getWorkflow(created.id);
  assert.equal(wf.status, "completed", wf.error);
  for (const step of wf.steps) {
    const task = f.relay.getTask(step.taskId), copied = task.input.attachments;
    assert.equal(copied.length, 1); assert.notEqual(copied[0], f.image.id);
    assert.equal(f.relay.files.get(copied[0]).sessionId, step.sessionId);
    assert.deepEqual(f.relay.files.readBuffer(copied[0]), Buffer.from(PNG, "base64"));
  }
  for (const row of f.transports.filter(row => !row.metadataOnly)) {
    const prompts = row.requests.filter(request => request.method === "session/prompt");
    assert.equal(prompts.length, 1);
    assert.deepEqual(prompts[0].params.prompt.filter(block => block.type === "image"), [{ type: "image", data: PNG, mimeType: "image/png" }]);
  }
  assert.equal(f.relay.files.get(f.image.id).sessionId, f.parent.id);
});

test("unsupported later ACP target rejects whole workflow before tasks/children and retains the source upload", async t => {
  const f = fixture(t, { kimi: { promptCapabilities: { image: false } } });
  await assert.rejects(f.relay.prepareWorkflowImageInput(f.body()), /图片/);
  assert.equal(Object.keys(f.relay.store.state.workflows).length, 0);
  assert.equal(Object.keys(f.relay.store.state.tasks).length, 0);
  assert.equal(Object.keys(f.relay.store.state.sessions).length, 1);
  assert.ok(f.parent.draftAttachments.some(file => file.id === f.image.id));
  assert.ok(f.transports.every(row => row.requests.every(request => request.method === "initialize")));
});

test("workflow image proof cannot be forged, reused after config changes, or serialized into JSON", async t => {
  const f = fixture(t);
  assert.throws(() => f.relay.createWorkflow(f.body()), /图片.*核对|图片.*确认/);
  const prepared = await f.relay.prepareWorkflowImageInput(f.body());
  assert.throws(() => f.relay.createWorkflow(JSON.parse(JSON.stringify(prepared))), /图片.*核对|图片.*确认/);
  f.relay.patchSettings({ agentDefaults: { kimi: { effort: "high" } } });
  assert.throws(() => f.relay.createWorkflow(prepared), /变化|重新/);
  assert.equal(Object.keys(f.relay.store.state.workflows).length, 0);
});

test("accepted image workflow retries return their receipt without probing changed bindings or rereading removed uploads", async t => {
  const f = fixture(t);
  const request = { ...f.body(), autoStart: false, clientRequestId: "synthetic-retry" };
  const created = f.relay.createWorkflow(await f.relay.prepareWorkflowImageInput(request));
  const metadataCount = f.transports.length;
  fs.unlinkSync(f.relay.files.absPath(f.image.id));
  f.relay.putConnection("kimi", { name: "Changed synthetic", protocol: "acp", command: "changed-never-executed", enabled: true });
  const retry = await f.relay.prepareWorkflowImageInput(request);
  assert.equal(f.relay.createWorkflow(retry).id, created.id);
  assert.equal(f.transports.length, metadataCount);
  assert.throws(() => f.relay.createWorkflow({ ...retry, goal: "different intent" }), /clientRequestId/);
  assert.equal(Object.keys(f.relay.store.state.tasks).length, 0);
});

test("persisted image workflow needs fresh start evidence and checks all targets before dispatch", async t => {
  const f = fixture(t);
  const created = f.relay.createWorkflow(await f.relay.prepareWorkflowImageInput({ ...f.body(), autoStart: false }));
  // This round-trip drops only process-local evidence, as a store reload does.
  const wf = JSON.parse(JSON.stringify(f.relay.store.state.workflows[created.id]));
  f.relay.store.state.workflows[created.id] = wf;
  assert.throws(() => f.relay.startWorkflow(wf.id), /图片.*核对|图片.*确认/);
  assert.equal(Object.keys(f.relay.store.state.tasks).length, 0);
  const prepared = await f.relay.prepareWorkflowImageInput(wf, { action: "start" });
  f.relay.startWorkflow(wf.id, prepared);
  await settle(f.relay, wf.id);
  assert.equal(f.relay.getWorkflow(wf.id).status, "completed", f.relay.getWorkflow(wf.id).error);
});

test("combined explicit text and images enforce the final attachment count before any preflight or task", async t => {
  const f = fixture(t), attachments = [f.image.id];
  for (let i = 0; i < 12; i++) {
    f.parent.draftAttachments = [];
    attachments.push(f.relay.addAttachment(f.parent.id, {
      name: `synthetic-${i}.txt`, mime: "text/plain", data: Buffer.from("synthetic").toString("base64"),
    }).id);
  }
  let reads = 0;
  f.relay.files.readBufferAsync = async () => { reads++; throw Error("must validate budgets before reading"); };
  await assert.rejects(f.relay.prepareWorkflowImageInput({ ...f.body(), attachments }), /最多 12 个附件/);
  assert.equal(reads, 0);
  assert.equal(f.transports.length, 0);
  assert.equal(Object.keys(f.relay.store.state.tasks).length, 0);
});

test("workflow forwards explicit files once per child and does not preload history beyond the remaining budget", async t => {
  const f = fixture(t), files = f.relay.files;
  const pdf = Buffer.from("%PDF-synthetic\0\xff", "binary");
  const document = files.add({ sessionId: f.parent.id, name: "report.pdf", mime: "application/pdf", data: pdf });
  const history = Array.from({ length: 11 }, (_, index) => files.add({
    sessionId: f.parent.id, name: "note-" + index + ".txt", mime: "text/plain", data: Buffer.from("note" + index),
  }));
  f.parent.messages.push({ id: "synthetic-history", role: "user", text: "Earlier notes", attachments: history });
  const read = files.readBufferAsync, reads = [];
  files.readBufferAsync = async id => { reads.push(id); return read(id); };
  const body = { ...f.body(), attachments: [f.image.id, document.id], references: [{ id: document.id }] };
  const prepared = await f.relay.prepareWorkflowImageInput(body);
  assert.equal(reads.filter(id => id === document.id).length, 1);
  assert.ok(!reads.includes(history[10].id), "history in excess of the budget must not be read");
  const created = f.relay.createWorkflow(prepared);
  await settle(f.relay, created.id);
  const wf = f.relay.getWorkflow(created.id);
  assert.equal(wf.status, "completed", wf.error);
  for (const step of wf.steps) {
    const input = f.relay.getTask(step.taskId).input;
    assert.equal(input.attachments.length, 12);
    assert.equal(input.references.length, 1);
    const [copyId] = input.references;
    assert.notEqual(copyId, document.id);
    assert.equal(input.attachments.filter(id => id === copyId).length, 1);
    assert.equal(files.get(copyId).sessionId, step.sessionId);
    assert.equal(files.get(copyId).kind, "file");
    assert.deepEqual(files.readBuffer(copyId), pdf);
    assert.match(input.text, /附件未转发.*note-10\.txt/);
  }
});

test("workflow enforces the separate image count before probing engines or copying files", async t => {
  const f = fixture(t);
  const ids = [f.image.id];
  for (let i = 0; i < 8; i++) ids.push(f.relay.files.add({
    sessionId: f.parent.id, name: "extra.png", mime: "image/png", data: PNG,
  }).id);
  await assert.rejects(f.relay.prepareWorkflowImageInput({ ...f.body(), attachments: ids }), /8.*图|图片.*数量/);
  assert.equal(f.transports.length, 0);
  assert.equal(Object.keys(f.relay.store.state.tasks).length, 0);
});

test("workflow refuses a missing required document before creating tasks or probing images", async t => {
  const f = fixture(t), files = f.relay.files;
  const doc = files.add({ sessionId: f.parent.id, name: "missing.pdf", mime: "application/pdf", data: Buffer.from("%PDF-synthetic") });
  fs.unlinkSync(files.absPath(doc.id));
  await assert.rejects(f.relay.prepareWorkflowImageInput({ ...f.body(), references: [doc.id] }),
    err => [400, 404, 409].includes(err.statusCode));
  assert.equal(f.transports.length, 0);
  assert.equal(Object.keys(f.relay.store.state.tasks).length, 0);
});

test("parallel copy failure dispatches no member, discards partial clones and can be retried", async t => {
  const f = fixture(t), files = f.relay.files;
  const doc = files.add({ sessionId: f.parent.id, name: "report.pdf", mime: "application/pdf", data: Buffer.from("%PDF-synthetic") });
  const input = await f.relay.prepareWorkflowImageInput({ ...f.body(), references: [doc.id] });
  const original = files.add, clones = [];
  files.add = (...args) => {
    if (clones.length === 3) throw Error("synthetic clone failure");
    const item = original(...args);
    clones.push(files.absPath(item.id));
    return item;
  };
  const created = f.relay.createWorkflow(input);
  files.add = original;
  assert.equal(created.status, "paused");
  assert.match(created.error, /synthetic clone failure/);
  assert.equal(Object.keys(f.relay.store.state.tasks).length, 0);
  assert.equal(clones.length, 3);
  assert.ok(clones.every(file => !fs.existsSync(file)));
  assert.deepEqual(Object.keys(files.index).sort(), [f.image.id, doc.id].sort());
  assert.ok(f.parent.draftAttachments.some(file => file.id === f.image.id));
  f.relay.resumeWorkflow(created.id, await f.relay.prepareWorkflowImageInput(created, { action: "resume" }));
  await settle(f.relay, created.id);
  assert.equal(f.relay.getWorkflow(created.id).status, "completed", f.relay.getWorkflow(created.id).error);
  assert.equal(Object.keys(f.relay.store.state.tasks).length, 2);
});

test("paused image children resume using fresh owner-bound proofs and keep the original parent image", async t => {
  const f = fixture(t);
  const created = f.relay.createWorkflow(await f.relay.prepareWorkflowImageInput(f.body()));
  f.relay.pauseWorkflow(created.id);
  await new Promise(resolve => setImmediate(resolve));
  const wf = f.relay.getWorkflow(created.id);
  assert.equal(wf.status, "paused");
  assert.throws(() => f.relay.resumeWorkflow(wf.id), /图片.*核对|图片.*确认/);
  const prepared = await f.relay.prepareWorkflowImageInput(wf, { action: "resume" });
  f.relay.resumeWorkflow(wf.id, prepared);
  await settle(f.relay, wf.id);
  assert.equal(f.relay.getWorkflow(wf.id).status, "completed", f.relay.getWorkflow(wf.id).error);
  assert.equal(f.relay.files.get(f.image.id).sessionId, f.parent.id);
  const prompts = f.transports.flatMap(row => row.requests.filter(request => request.method === "session/prompt"));
  assert.equal(prompts.length, 2);
  assert.ok(prompts.every(request => request.params.prompt.some(block => block.type === "image" && block.data === PNG)));
});

test("unselected historical images are named explicitly and never inherited by workflow children", async t => {
  const f = fixture(t);
  f.parent.messages.push({ id: "synthetic-history", role: "user", text: "Previously sent pixel", attachments: [f.image] });
  f.parent.draftAttachments = [];
  const created = f.relay.createWorkflow({ ...f.body(), attachments: [] });
  await settle(f.relay, created.id);
  assert.equal(f.relay.getWorkflow(created.id).status, "completed");
  assert.ok(f.transports.every(row => !row.metadataOnly));
  const prompts = f.transports.flatMap(row => row.requests.filter(request => request.method === "session/prompt"));
  assert.equal(prompts.length, 2);
  for (const prompt of prompts) {
    assert.equal(prompt.params.prompt.some(block => block.type === "image"), false);
    assert.match(prompt.params.prompt.find(block => block.type === "text").text, /历史图片未明确选择.*synthetic\.png/);
  }
});

test("parallel workflow prepares large files asynchronously and keeps child snapshots after the response", async t => {
  const { Readable } = require("node:stream");
  const f = fixture(t), files = f.relay.files;
  const block = Buffer.alloc(1024 * 1024, 0x61);
  const file = await f.relay.addAttachmentStream(f.parent.id, {
    name: "large.csv", mime: "text/csv", bytes: block.length * 26, clientRequestId: "workflow-large",
  }, Readable.from(Array(26).fill(block)));
  let release;
  const input = await f.relay.prepareWorkflowImageInput({ ...f.body(), attachments: [file.id] },
    { onClose: fn => { release = fn; } });
  const syncCopy = t.mock.method(fs, "copyFileSync", () => assert.fail("blocking workflow copy"));
  const created = f.relay.createWorkflow(input);
  syncCopy.mock.restore();
  release();
  const { waitUntil } = require("./helpers");
  await waitUntil(() => ["completed", "failed"].includes(f.relay.getWorkflow(created.id).status), 5000);
  const wf = f.relay.getWorkflow(created.id);
  assert.equal(wf.status, "completed", wf.error);
  for (const step of wf.steps) {
    const [copy] = f.relay.getTask(step.taskId).input.attachments;
    assert.equal(files.get(copy).sessionId, step.sessionId);
    assert.equal((await files.verifyAsync(copy)).rec.sha256, files.get(file.id).sha256);
  }
});

test("explicit text and image bytes share the aggregate limit", async t => {
  const f = fixture(t), attachments = [f.image.id];
  const { MAX_TOTAL } = require("../lib/attachments");
  // Admission uses indexed sizes. Exercise the full limit without allocating 1 GiB.
  for (let i = 0; i < 2; i++) {
    f.parent.draftAttachments = [];
    const { id } = f.relay.addAttachment(f.parent.id, {
      name: `synthetic-size-${i}.txt`, mime: "text/plain", data: Buffer.from("synthetic"),
    });
    f.relay.files.get(id).bytes = MAX_TOTAL / 2;
    attachments.push(id);
  }
  let reads = 0;
  f.relay.files.readBufferAsync = f.relay.files.readForCopyAsync = async () => { reads++; throw Error("must validate budgets before reading"); };
  await assert.rejects(f.relay.prepareWorkflowImageInput({ ...f.body(), attachments }), /大小限制/);
  assert.equal(reads, 0);
  assert.equal(f.transports.length, 0);
  assert.equal(Object.keys(f.relay.store.state.tasks).length, 0);
});

test("configuration changes during metadata-only initialize reject before workflow mutation", async t => {
  let changed = false;
  const f = fixture(t, { onInitialize(options, relay) {
    if (changed || !options.metadataOnly) return;
    changed = true;
    relay.patchSettings({ agentDefaults: { kimi: { effort: "high" } } });
  } });
  await assert.rejects(f.relay.prepareWorkflowImageInput(f.body()), /变化|重新/);
  assert.equal(Object.keys(f.relay.store.state.workflows).length, 0);
  assert.equal(Object.keys(f.relay.store.state.tasks).length, 0);
  assert.equal(Object.keys(f.relay.store.state.sessions).length, 1);
  assert.ok(f.parent.draftAttachments.some(file => file.id === f.image.id));
});
