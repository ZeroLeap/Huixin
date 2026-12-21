"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createRelay } = require("../lib/relay");
const { classifyError } = require("../lib/errors");
const { createMemoryVault } = require("../lib/model-sources");

const warning = "⚠ agent executor error: generating and executing: resolving message[153] media: mediaresolve: request inline media budget exceeded: request media exceeds limit 25165824";
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==";
const sendOpts = { engine: "antigravity", executionMode: "full", attachments: [], keepDraft: true };

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mh-agy-media-"));
  const home = path.join(dir, "empty-home");
  const calls = { new: 0, loads: [], prompts: [], result: warning, timeouts: 0 };
  const relay = createRelay({
    dataDir: dir, artifactTimer: false, schedules: { timer: false }, projectMenu: { timer: false },
    modelSourceVault: createMemoryVault(), antigravityAccountVault: createMemoryVault(),
    skillRoots: [], mcpSources: [], libraryHome: home, integrationEnv: {}, nativeHistory: { home },
    resolveEngines: () => [], git: { run: async () => ({ ok: false }) },
    createGrok: () => ({
      protocol: "acp", antigravityTransport: "native-acp", client: { closed: false },
      agentCapabilities: () => ({ promptCapabilities: { image: true }, loadSession: true }),
      async start() {},
      async initialize() {
        if (calls.timeouts > 0) {
          calls.timeouts--;
          throw Object.assign(new Error("initialize timed out after 45000ms"), { code: "REQUEST_TIMEOUT" });
        }
        return { protocolVersion: 1, agentCapabilities: this.agentCapabilities() };
      },
      async sessionNew() { return { sessionId: calls.newId || "native-" + ++calls.new }; },
      async sessionLoad({ sessionId }) { calls.loads.push(sessionId); return { sessionId }; },
      async sessionPrompt(p) {
        calls.prompts.push(p);
        return { stopReason: "end_turn", executionEnded: true, text: calls.result };
      },
      async close() { this.client.closed = true; return { exited: true, processExitConfirmed: true }; },
    }),
  });
  relay.store.state.settings.autoCollectArtifacts = false;
  relay.store.state.connections.antigravity = { id: "antigravity", command: path.join(dir, "agy.exe"), args: ["acp"], protocol: "acp", enabled: true };
  relay.registry.imageCapabilities = async () => ({ image: true });
  t.after(async () => {
    await relay.close({ discardWrites: true });
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const session = relay.createSession({ project: dir, engine: "antigravity", executionMode: "full" });
  const image = name => relay.files.add({ sessionId: session.id, name, data: png, mime: "image/png" });
  return { relay, session, calls, image };
}

test("Antigravity continues a confirmed media failure across a pre-delivery timeout without replay", async t => {
  const { relay, session, calls, image } = fixture(t);
  await relay.send(session.id, "核对分镜", sendOpts);
  const failed = session.messages.at(-1);
  assert.equal(failed.errorCode, "MEDIA_BUDGET_EXCEEDED");
  assert.equal(session.nativeId, "native-1");
  calls.result = "已核对";
  calls.timeouts = 2;
  await relay.send(session.id, "继续", sendOpts);
  assert.equal(session.messages.at(-1).deliveryState, "not_delivered");
  assert.equal(session.nativeId, "native-1");
  assert.equal(calls.prompts.length, 1);
  session.draftAttachments = [image("private-draft.png")];
  session.messages.push({ role: "agent", engine: "codex", text: "private-other-engine", status: "completed", id: "other" });
  await relay.send(session.id, "继续检查", { ...sendOpts, shareContext: false });
  assert.equal(session.messages.at(-1).status, "completed");
  assert.deepEqual(calls.loads, []);
  assert.equal(session.nativeId, "native-2");
  assert.equal(session.archivedNativeIds.at(-1).nativeId, "native-1");
  assert.equal(failed.nativeId, "native-1");
  t.mock.method(require("node:child_process"), "execFile", () => assert.fail("stale recovery must not invoke compact"));
  for (const mode of ["fresh-handoff", "compact"]) {
    await assert.rejects(relay.recoverNativeSession(session.id, {
      mode, engine: "antigravity", expectedNativeId: failed.nativeId,
    }), { statusCode: 409 });
  }
  assert.equal(session.nativeId, "native-2");
  assert.equal(calls.prompts.length, 2);
  assert.match(calls.prompts[1].text, /执行权交接包/);
  assert.match(calls.prompts[1].text, /核对分镜/);
  assert.doesNotMatch(calls.prompts[1].text, /private-draft|private-other-engine/);
  assert.equal(session.pendingHandoffCapsule, undefined);
  await relay.send(session.id, "反馈", sendOpts);
  assert.equal(calls.prompts[2].sessionId, "native-2");
  assert.doesNotMatch(calls.prompts[2].text, /执行权交接包/);
});

for (const manual of [true, false]) {
  test("Antigravity " + (manual ? "manual" : "automatic") + " handoff omits unseen old images but preserves explicit new images", async t => {
    const { relay, session, calls, image } = fixture(t);
    await relay.send(session.id, "处理旧图", sendOpts);
    const old = image("old.png"), current = image("current.png");
    session.messages.push({ role: "user", id: "unseen", text: "上次未转发", attachments: [old] });
    if (manual) await relay.recoverNativeSession(session.id, { engine: "antigravity", mode: "fresh-handoff" });
    calls.result = "新图已收";
    await relay.send(session.id, "核对新图", { ...sendOpts, attachments: [current.id] });
    assert.equal(session.messages.at(-1).status, "completed");
    assert.equal(calls.prompts[1].sessionId, "native-2");
    assert.match(calls.prompts[1].text, /未转发 1 张历史图片/);
    assert.equal(calls.prompts[1].prompt.filter(p => p.type === "image").length, 1);
    assert.ok(calls.prompts[1].prompt.some(p => p.text === "附件 current.png"));
    assert.deepEqual(session.messages.at(-1).contextTransfer.skippedImages.map(i => i.id), [old.id]);
  });
}

test("Antigravity never treats arbitrary mediaresolve errors as a budget failure", async t => {
  const { relay, session, calls } = fixture(t);
  calls.result = "⚠ agent executor error: mediaresolve: file not found";
  assert.notEqual(classifyError(new Error(calls.result)).code, "MEDIA_BUDGET_EXCEEDED");
  await relay.send(session.id, "检查路径", sendOpts);
  assert.notEqual(session.messages.at(-1).errorCode, "MEDIA_BUDGET_EXCEEDED");
  calls.result = "ok";
  await relay.send(session.id, "继续", sendOpts);
  assert.deepEqual(calls.loads, ["native-1"]);
});

test("a successful turn on the same binding supersedes the old budget failure", async t => {
  const { relay, session, calls } = fixture(t);
  await relay.send(session.id, "首次", sendOpts);
  calls.result = "精确续办";
  await relay.send(session.id, "续办", { ...sendOpts, skipContextTransfer: true, resumeNativeId: "native-1" });
  await relay.send(session.id, "继续", sendOpts);
  assert.equal(calls.new, 1);
  assert.equal(session.nativeId, "native-1");
  assert.deepEqual(calls.loads, ["native-1"]);
});

test("an explicit successful compact keeps the thread, a skipped compact still needs a handoff", async t => {
  const { relay, session, calls } = fixture(t);
  let output = "No conversations to compact";
  t.mock.method(require("node:child_process"), "execFile", (_bin, _args, _options, callback) => callback(null, output, ""));
  const compact = () => relay.recoverNativeSession(session.id, { engine: "antigravity", mode: "compact" });
  await relay.send(session.id, "检查", sendOpts);
  assert.equal((await compact()).skippedRecent, true);
  await relay.send(session.id, "继续", sendOpts);
  assert.equal(session.nativeId, "native-2");
  output = "Compacted 1 conversation";
  assert.equal((await compact()).ok, true);
  calls.result = "完成";
  await relay.send(session.id, "继续", sendOpts);
  assert.deepEqual(calls.loads, ["native-2"]);
  assert.equal(session.nativeId, "native-2");
});

test("a rejected replacement keeps the old native ID and never submits to it", async t => {
  const { relay, session, calls } = fixture(t);
  await relay.send(session.id, "首次", sendOpts);
  calls.newId = session.nativeId;
  await relay.send(session.id, "继续", sendOpts);
  assert.equal(session.messages.at(-1).deliveryState, "not_delivered");
  assert.equal(session.nativeId, "native-1");
  assert.equal(session.archivedNativeIds, undefined);
  assert.equal(calls.prompts.length, 1);
  assert.deepEqual(calls.loads, []);
});

test("explicit handoff detaches only the matching linked history; an unconfirmed execution blocks it", async t => {
  const { relay, session, calls } = fixture(t);
  await relay.send(session.id, "核对文件", sendOpts);
  const ref = { engine: "antigravity", id: "synthetic", nativeId: session.nativeId };
  session.nativeHistory = ref;
  session.nativeHistories = { antigravity: ref, codex: { engine: "codex", nativeId: "other" } };
  const recover = () => relay.recoverNativeSession(session.id, { engine: "antigravity", expectedNativeId: ref.nativeId });
  session.stopState = "unconfirmed";
  await assert.rejects(recover(), { statusCode: 409 });
  assert.equal(session.nativeId, ref.nativeId);
  session.stopState = null;
  await recover();
  assert.equal(relay.nativeHistoryBinding(session, "antigravity"), null);
  assert.equal(relay.nativeHistoryBinding(session, "codex").nativeId, "other");
  calls.result = "已恢复";
  await relay.send(session.id, "继续", sendOpts);
  assert.equal(session.messages.at(-1).status, "completed");
  assert.equal(session.nativeId, "native-2");
});

test("failed recovery save rolls back the binding, cursor and queued attempt before submission", async t => {
  const { relay, session, calls } = fixture(t);
  await relay.send(session.id, "检查", sendOpts);
  const before = session.contextCursors.antigravity;
  const save = relay.saveNow;
  let refused = false;
  relay.saveNow = () => {
    if (!refused && session.nativeId === "native-2") {
      refused = true;
      throw new Error("synthetic recovery save failure");
    }
    return save();
  };
  const task = relay.enqueueTask({ sessionId: session.id, text: "继续", ...sendOpts });
  await t.waitFor(() => assert.equal(relay.getTask(task.id).status, "failed"), { timeout: 8000 });
  assert.equal(refused, true);
  assert.match(session.messages.at(-1).error, /synthetic recovery save failure/);
  assert.equal(session.nativeId, "native-1");
  assert.equal(relay.getTask(task.id).nativeId, "native-1");
  assert.equal(session.messages.at(-1).nativeId, "native-1");
  assert.deepEqual(session.contextCursors.antigravity, before);
  assert.equal(session.archivedNativeIds, undefined);
  assert.equal(session.pendingHandoffCapsule, undefined);
  assert.equal(calls.prompts.length, 1);
});

test("group reviewer can resume a timed-out continuation, preserving role and other member bindings", async t => {
  const { relay, session, calls } = fixture(t);
  const space = relay.createSpace({ name: "合成工作组", mode: "mention", folders: [session.project], members: [
    { name: "审美总监", engine: "antigravity", executionMode: "full", brief: "核实每个镜头" },
    { name: "编导", engine: "antigravity", executionMode: "full" },
  ] }).space;
  const [reviewer, writer] = space.members;
  const parent = relay.createSession({ spaceId: space.id, project: session.project, engine: "antigravity" });
  const send = (member, text) => relay.enqueueTask({ sessionId: parent.id, memberId: member.id, text, allowAutoMention: false });
  const wait = async (task, status) => {
    await t.waitFor(() => assert.ok(!parent.busy && !["queued", "running"].includes(relay.getTask(task.id).status)), { timeout: 8000 });
    assert.equal(relay.getTask(task.id).status, status, relay.getTask(task.id).error);
  };
  calls.result = "已编排";
  await wait(send(writer, "编排"), "completed");
  const writerLane = relay.getSession(parent.groupLanes[writer.id]);
  const writerRuntime = relay.runtimes.get(writerLane.id);
  await wait(send(reviewer, "检查"), "completed");
  const lane = relay.getSession(parent.groupLanes[reviewer.id]);
  calls.result = warning;
  const rejected = send(reviewer, "复审");
  await wait(rejected, "failed");
  assert.equal(relay.getTask(rejected.id).errorCode, "MEDIA_BUDGET_EXCEEDED");
  calls.result = "审查完成";
  calls.timeouts = 2;
  const timeout = send(reviewer, "继续");
  await wait(timeout, "failed");
  const resumed = relay.resumeTask(timeout.id);
  await wait(resumed, "completed");
  assert.equal(relay.resumeTask(timeout.id).id, resumed.id);
  assert.equal(calls.prompts.length, 4);
  assert.deepEqual(calls.loads, []);
  assert.match(calls.prompts.at(-1).text, /核实每个镜头/);
  assert.match(calls.prompts.at(-1).text, /执行权交接包/);
  assert.equal(lane.nativeId, "native-3");
  assert.equal(relay.getTask(resumed.id).nativeId, "native-3");
  assert.equal(relay.getTask(rejected.id).nativeId, "native-2");
  assert.equal(writerLane.nativeId, "native-1");
  assert.equal(relay.runtimes.get(writerLane.id), writerRuntime);
  await assert.rejects(relay.recoverNativeSession(parent.id, {
    engine: "antigravity", memberId: reviewer.id, expectedNativeId: "native-2",
  }), { statusCode: 409 });
  assert.equal(lane.nativeId, "native-3");
});
