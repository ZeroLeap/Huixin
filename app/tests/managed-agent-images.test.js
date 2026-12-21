"use strict";
// Full managed host -> trusted copy/preflight -> queued payload with synthetic
// attachment IDs only. No filesystem, engine process, credentials or network.
const test = require("node:test"), assert = require("node:assert/strict");
const { createManagedAgents, MANAGED_ORIGIN } = require("../lib/managed-agents");
const { createManagedTools } = require("../../probes/adapters/pi-managed-tools");
const INTAKE = Symbol("synthetic-image-intake");
const tick = () => new Promise(resolve => setImmediate(resolve));
function fixture(options = {}) {
  const parent = { id: "parent", engine: "pi", model: "image-model", project: "/synthetic/project", permissionRevision: 0, messages: [
    { id: "old-user", role: "user", attachments: [{ id: "old-history-image", kind: "image" }] },
    { id: "current-user", role: "user", attachments: [{ id: "current-image", kind: "image" }] } ] };
  const state = { sessions: { parent }, tasks: {}, settings: { sourceConcurrencyLimits: { source: 4 } } }, adapter = {}, copies = [], preflights = [], enqueues = [], saves = [];
  const job = { sessionId: "parent", adapter, protocol: "pi-sdk", engine: "pi", nativeId: "native-parent", turnId: "turn-parent", taskId: "parent-task", userMessageId: "current-user",
    imageAttachmentIds: options.noImages ? [] : ["current-image"], model: "image-model", project: parent.project, sourceConnectionId: "source", sourceConnectionRevision: 1, ranTurn: true, consumeEvents: true };
  const source = { id: "source", revision: 1, models: [{ id: "image-model", input: ["text", "image"] }] };
  const relay = { store: { state }, now: () => "2026-11-15T10:00:00.000Z", getSession(id) { return state.sessions[id]; }, getJob: id => id === "parent" ? job : null,
    modelSources: { get: id => id === "source" ? source : null }, touchSession() {}, saveNow() { saves.push(JSON.parse(JSON.stringify(state))); }, emitSession() {},
    _backendServices: { scheduler: { kick() {} } }, subscribeTask: () => () => {}, cancelTask: async () => {},
    createSession(body) { const child = { ...body, id: "child-" + Object.keys(state.sessions).length, messages: [], managedOrigin: body[MANAGED_ORIGIN] }; state.sessions[child.id] = child; return child; },
    copyManagedImageAttachments(args) {
      copies.push(args); if (options.copyError) throw options.copyError;
      const ids = args.sourceAttachmentIds.map((_, index) => args.childSessionId + "-image-" + index);
      return { ids, bindings: args.sourceAttachmentIds.map((sourceAttachmentId, index) => ({ sourceOwnerSessionId: options.wrongOwner ? "foreign" : args.parentSessionId,
        sourceAttachmentId, targetOwnerSessionId: args.childSessionId, targetAttachmentId: ids[index], bytes: 32, sha256: "a".repeat(64) })) };
    },
    async prepareImageInput(id, input, controls = {}) {
      preflights.push({ id, input, controls }); if (options.prepareGate) await options.prepareGate;
      if (options.waitForAbort) await new Promise((_resolve, reject) => {
        const abort = () => reject(Object.assign(new Error("图片预检已随父工具取消"), { code: "ABORT_ERR" }));
        if (controls.signal?.aborted) abort(); else controls.signal?.addEventListener("abort", abort, { once: true });
      });
      if (options.unsupported) throw Object.assign(new Error("目标模型未许可图片输入"), { code: "IMAGE_UNSUPPORTED", statusCode: 400 });
      return { ...input, [INTAKE]: true };
    },
    enqueueTask(input) {
      if (input.attachments?.length) assert.equal(input[INTAKE], true, "image preflight trusted symbol must survive enqueue");
      enqueues.push(input); const id = "child-task-" + enqueues.length, s = state.sessions[input.sessionId], response = "reply-" + id;
      s.messages.push({ id: response, role: "agent", status: "completed", text: input.attachments?.length ? "SAW_CURRENT_IMAGE" : "TEXT_ONLY_BY_REQUEST", taskId: id });
      const task = { id, sessionId: s.id, status: "completed", startedAt: "synthetic", executionEnded: true, responseMessageId: response, input: { ...input } }; state.tasks[id] = task; return task;
    },
  };
  if (options.missingCopy) delete relay.copyManagedImageAttachments;
  if (options.missingPrepare) delete relay.prepareImageInput;
  const managed = createManagedAgents(relay), host = managed.forSession("parent", () => adapter);
  const context = toolCallId => ({ nativeSessionId: "native-parent", turnId: "turn-parent", toolCallId });
  return { managed, host, tools: createManagedTools({ host, getContext: context }), context, relay, parent, job, state, copies, preflights, enqueues, saves };
}
test("default delegation copies only current-turn images; an explicit opt-out stays text-only", async () => {
  const f = fixture(), tool = f.tools.find(t => t.name === "mh_delegate_tasks");
  assert.equal(tool.parameters.properties.tasks.items.properties.inheritCurrentImages.type, "boolean");
  const result = await tool.execute("batch-with-images", { tasks: [{ title: "image child", instruction: "inspect current image" }, { title: "text child", instruction: "do text check", inheritCurrentImages: false }] });
  assert.equal(result.details.children.length, 2); assert.equal(f.copies.length, 1);
  assert.deepEqual(f.copies[0].sourceAttachmentIds, ["current-image"]);
  assert.equal(f.copies[0].parentSessionId, "parent"); assert.equal(f.copies[0].parentTaskId, "parent-task"); assert.equal(f.copies[0].parentTurnId, "turn-parent"); assert.equal(f.copies[0].parentUserMessageId, "current-user");
  assert.equal(f.enqueues[0].attachments.length, 1); assert.deepEqual(f.enqueues[1].attachments || [], []);
  assert.match(result.details.children[0].text, /SAW_CURRENT_IMAGE/); assert.match(result.details.children[1].text, /TEXT_ONLY_BY_REQUEST/);
  assert.equal(JSON.stringify(f.copies).includes("old-history-image"), false);
  const firstRef = Object.values(f.parent.managedInvocations)[0].children[0];
  assert.deepEqual(firstRef.imageRequest.sourceAttachmentIds, ["current-image"]);
  assert.equal(firstRef.imageBindings[0].sourceOwnerSessionId, "parent");
  assert.equal(f.state.sessions[firstRef.sessionId].managedOrigin.imageAttachmentIds[0], f.enqueues[0].attachments[0]);
  const firstSavedChild = f.saves.find(snapshot => snapshot.sessions[firstRef.sessionId])?.sessions[firstRef.sessionId];
  assert.deepEqual(firstSavedChild.managedOrigin.imageRequest.sourceAttachmentIds, ["current-image"], "first durable child identity already carries source image intent");
  const again = await tool.execute("batch-with-images", { tasks: [{ title: "image child", instruction: "inspect current image" }, { title: "text child", instruction: "do text check", inheritCurrentImages: false }] });
  assert.deepEqual(again.details.children.map(c => c.sessionId), result.details.children.map(c => c.sessionId)); assert.equal(f.copies.length, 1); assert.equal(f.enqueues.length, 2);
});
test("unsupported image targets are not silently dispatched without images or copied twice on replay", async () => {
  const f = fixture({ unsupported: true }), input = { title: "image child", instruction: "inspect" };
  const result = await f.host.spawnAgent(f.context("unsupported"), input);
  assert.equal(result.status, "failed"); assert.match(result.error, /图片/); assert.equal(f.enqueues.length, 0); assert.equal(f.copies.length, 1);
  const again = await f.host.spawnAgent(f.context("unsupported"), input);
  assert.equal(again.sessionId, result.sessionId); assert.equal(f.copies.length, 1); assert.equal(f.preflights.length, 1);
});
test("a parent stopped during image metadata preparation cannot later dispatch a child", async () => {
  let release; const gate = new Promise(resolve => { release = resolve; }), f = fixture({ prepareGate: gate });
  const pending = f.host.spawnAgent(f.context("cancel-preflight"), { title: "image child", instruction: "inspect" });
  for (let i = 0; i < 20 && !f.preflights.length; i++) await tick();
  assert.equal(f.preflights.length, 1); f.job.stopRequested = true; release();
  const result = await pending; assert.equal(result.status, "failed"); assert.equal(f.enqueues.length, 0);
});
test("missing trusted image hooks or forged copy ownership fail explicitly before enqueue", async () => {
  for (const options of [{ missingCopy: true }, { missingPrepare: true }, { wrongOwner: true }]) {
    const f = fixture(options), result = await f.host.spawnAgent(f.context("missing"), { title: "image child", instruction: "inspect" });
    assert.equal(result.status, "failed"); assert.match(result.error, /图片|附件|归属/); assert.equal(f.enqueues.length, 0);
  }
});
test("text-only legacy callers need no image hooks and model arguments cannot inject source IDs", async () => {
  const f = fixture({ noImages: true, missingCopy: true, missingPrepare: true });
  const result = await f.host.spawnAgent(f.context("legacy"), { title: "legacy", instruction: "text check" }); assert.equal(result.status, "completed");
  assert.equal(f.copies.length, 0);
  const tool = f.tools.find(t => t.name === "mh_spawn_agent");
  for (const extra of [{ imageAttachmentIds: ["foreign-image"] }, { attachments: ["foreign-image"] }, { inheritCurrentImages: "yes" }]) {
    await assert.rejects(tool.execute("invalid", { title: "bad", instruction: "bad", ...extra }));
  }
  const child = f.state.sessions[result.sessionId];
  assert.throws(() => f.managed.assertChildBinding(child, { attachments: ["foreign-image"] }), /图片|附件/);
});
test("image preflight cannot outlive parent permission or turn identity changes", async () => {
  for (const mutate of [f => { f.parent.permissionRevision++; }, f => { f.job.turnId = "replacement-turn"; }]) {
    let release; const gate = new Promise(resolve => { release = resolve; }), f = fixture({ prepareGate: gate });
    const pending = f.host.spawnAgent(f.context("changed-owner"), { title: "image child", instruction: "inspect" });
    for (let i = 0; i < 20 && !f.preflights.length; i++) await tick();
    assert.equal(f.preflights.length, 1); mutate(f); release();
    const result = await pending; assert.equal(result.status, "failed"); assert.equal(f.enqueues.length, 0);
  }
});
test("child attachment input cannot replace the copied IDs with even another child-owned attachment", async () => {
  const f = fixture(), result = await f.host.spawnAgent(f.context("fixed-images"), { title: "image child", instruction: "inspect" }), child = f.state.sessions[result.sessionId];
  const allowed = child.managedOrigin.imageAttachmentIds;
  f.managed.assertChildBinding(child, { attachments: allowed.slice() });
  for (const attachments of [[], ["child-owned-but-not-copied"], allowed.concat(allowed)]) assert.throws(() => f.managed.assertChildBinding(child, { attachments }), /附件/);
});
test("parent tool cancellation signal directly cancels a pending image preflight", async () => {
  const f = fixture({ waitForAbort: true }), abort = new AbortController();
  const pending = f.host.spawnAgent(f.context("abort-preflight"), { title: "image child", instruction: "inspect" }, abort.signal);
  for (let i = 0; i < 20 && !f.preflights.length; i++) await tick();
  assert.equal(f.preflights.length, 1); assert.equal(f.preflights[0].controls.signal, abort.signal);
  f.job.stopRequested = true; abort.abort();
  const result = await pending; assert.equal(result.status, "failed"); assert.equal(f.enqueues.length, 0); assert.match(result.error, /取消/);
});
