"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { parseSwarmTask, resolveGroupTargets } = require("../lib/group-chat");
const { prepareSpaceInput } = require("../lib/spaces");
const { createRelay } = require("../lib/relay");
const { createMemoryVault } = require("../lib/model-sources");

test("a standalone Swarm marker keeps the surrounding lines in order and preserves leading command semantics", () => {
  assert.equal(parseSwarmTask("摘录日志\n/swarm"), "摘录日志");
  assert.equal(parseSwarmTask("A  B\r\n  ／swarm \t\r\nC\r\n\r\nD"), "A  B\r\nC\r\n\r\nD");
  assert.equal(parseSwarmTask("\n/swarm  Run tests\nReview results"), " Run tests\nReview results");
  assert.equal(parseSwarmTask("/swarm"), "");
  assert.equal(parseSwarmTask("示例\n~~~\n/swarm\n~~~\n/swarm\n执行"), "示例\n~~~\n/swarm\n~~~\n执行");
  for (const text of [
    "话题 /swarm", "正文\n/swarm/path", "正文\n/swarming", "正文\n/swarm board", "正文\n/swarm @member",
    "正文\n> /swarm", "正文\n    /swarm", "正文\n\t/swarm", "正文\n`/swarm`", "正文\n/swarm `demo`",
    "正文\n~~~js\n/swarm", "````txt\n```\n/swarm\n````",
  ]) assert.equal(parseSwarmTask(text), null, text);
});

test("multiline Swarm requires a single explicit Antigravity recipient even after role preparation", () => {
  const agy = { id: "agy", name: "Agy", engine: "antigravity", brief: "role\n/swarm" };
  const codex = { id: "codex", name: "Codex", engine: "codex", brief: "example\n/swarm" };
  const space = { mode: "free", members: [agy, codex] };
  const relay = { store: { state: { spaces: { group: space } } } };
  const route = body => resolveGroupTargets(space, prepareSpaceInput(relay, { spaceId: "group" }, body));
  const text = "分析 @Codex 的输出\n/swarm\n按顺序检查";
  const selected = route({ text, memberId: agy.id });
  assert.deepEqual(selected.targets, [agy]);
  assert.equal(selected.allowAutoMention, false);
  for (const selection of [
    {}, { memberId: codex.id }, { memberId: agy.id, groupBroadcast: true },
    { memberId: agy.id, groupMembers: [agy.id, codex.id] }, { memberId: agy.id, groupDefaultMemberId: agy.id },
  ]) assert.throws(() => route({ text, ...selection }), { code: "SWARM_MEMBER_REQUIRED" });
  assert.throws(() => route({ text: "board\n/swarm", memberId: agy.id }), { code: "COMMAND_INTERACTIVE_ONLY" });
  assert.deepEqual(route({ text: "normal", memberId: codex.id, groupBroadcast: true }).targets, space.members);
});

test("Relay moves only the marker on the ACP wire, rejects steering and checks the live catalog", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mh-swarm-multiline-"));
  const project = path.join(root, "project");
  fs.mkdirSync(project);
  const prompts = [];
  let advertised = true;
  const relay = createRelay({
    dataDir: path.join(root, "data"), resolveEngines: () => [], libraryHome: root, integrationEnv: {},
    skillRoots: [], mcpSources: [], nativeHistory: { home: root, roots: {} }, antigravityPrewarmLimit: 0,
    artifactTimer: false, schedules: { timer: false }, projectMenu: { timer: false },
    modelSourceVault: createMemoryVault(), antigravityAccountVault: createMemoryVault(),
    git: { run: async () => ({ ok: false }) },
    harnessScanner: { peek: () => [], subscribe: () => () => {}, status: () => ({}), async close() {} },
    createGrok: () => ({
      antigravityTransport: "native-acp", initializeResult: { agentCapabilities: { loadSession: true } },
      async start() {}, async initialize() {}, async sessionNew() { return { sessionId: "fake-acp" }; },
      listCommands: () => advertised ? [{ name: "swarm" }] : [],
      async sessionPrompt({ prompt }) {
        prompts.push(prompt[0].text);
        await assert.rejects(relay.steer(session.id, { text: "补充\n/swarm", clientRequestId: "steer-1",
          expectedTurnId: "active" }), { code: "COMMAND_STEER_UNSUPPORTED", deliveryState: "rejected" });
        return { stopReason: "end_turn", text: "done" };
      },
      async close() { return { exited: true, processExitConfirmed: true }; },
    }),
  });
  t.after(async () => {
    await relay.close();
    const real = fs.realpathSync(root);
    assert.equal(path.dirname(real), fs.realpathSync(os.tmpdir()));
    assert.match(path.basename(real), /^mh-swarm-multiline-/);
    fs.rmSync(real, { recursive: true, force: true });
  });
  relay.store.state.connections.antigravity = { id: "antigravity", protocol: "acp", enabled: true, command: "never-run" };
  relay.systemPrompts.render = async () => "Sample only\n/swarm\nDo not execute";
  const session = relay.createSession({ project, engine: "antigravity", executionMode: "full" });
  const send = text => relay.send(session.id, text, { executionMode: "full", autoCollectArtifacts: false });
  const draft = "Inspect logs\n/swarm\nPreserve  spacing";
  await send(draft);
  assert.equal(session.messages.at(-1).status, "completed", session.messages.at(-1).error);
  assert.equal(session.messages.find(m => m.role === "user").text, draft);
  assert.match(prompts[0], /^\/swarm Inspect logs\nPreserve  spacing\n\n[\s\S]*Sample only/);
  assert.equal(prompts[0].split("Inspect logs").length, 2);
  assert.doesNotMatch(prompts[0], /<mh-task-/);
  advertised = false;
  await send("regular message");
  assert.equal(session.messages.at(-1).status, "completed");
  assert.doesNotMatch(prompts[1], /^\/swarm/);
  await send("new job\n/swarm");
  assert.equal(session.messages.at(-1).errorCode, "COMMAND_UNSUPPORTED");
  assert.equal(session.messages.at(-1).deliveryState, "not_delivered");
  assert.equal(prompts.length, 2);
});
