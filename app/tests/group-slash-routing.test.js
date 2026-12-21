"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { plan } = require("../../v05/js/group-address");
const { resolveGroupTargets } = require("../lib/group-chat");
const { prepareSpaceInput } = require("../lib/spaces");
const { createRelay } = require("../lib/relay");
const { createMemoryVault } = require("../lib/model-sources");

const codex = { id: "m_cx", name: "Codex", engine: "codex", executionMode: "project", brief: "检查后端" };
const agy = { id: "m_ag", name: "Agy", engine: "antigravity", executionMode: "full", brief: "检查前端" };

function prepare(space, body) {
  return prepareSpaceInput({ store: { state: { spaces: { group: space } } } }, { spaceId: "group" }, body);
}

test("Swarm validates the submitted route even after a role prefix and automatic engine selection", () => {
  const space = { mode: "free", members: [agy, codex] };
  const text = "\n／swarm 检查 @Codex 的输出\n汇总结果";
  for (const route of [
    {}, { memberId: codex.id, groupBroadcast: true }, { memberId: codex.id, groupMembers: [codex.id, agy.id] },
    { memberId: agy.id, engine: "codex" }, { memberId: agy.id, groupBroadcast: true },
  ]) {
    const input = prepare(space, { text, ...route });
    assert.throws(() => resolveGroupTargets(space, input), { code: "SWARM_MEMBER_REQUIRED" }, JSON.stringify(route));
  }
  const accepted = resolveGroupTargets(space, prepare(space, { text, memberId: agy.id }));
  assert.deepEqual(accepted.targets, [agy]);
  assert.equal(accepted.allowAutoMention, false);
  const roleOnly = { mode: "free", members: [{ ...codex, brief: "/swarm role example" }, agy] };
  const input = prepare(roleOnly, { text: "普通任务", groupBroadcast: true, memberId: codex.id });
  assert.deepEqual(resolveGroupTargets(roleOnly, input).targets, roleOnly.members);
});

test("verified all-member and split addresses preserve directives after role preparation", () => {
  for (const mode of ["free", "mention"]) {
    const space = { mode, members: [codex, agy] };
    for (const text of ["@全体成员\n/goal 修复", "@Codex @Agy\n/plan 计划", "@Codex /review 检查\n@Agy /ssh demo"]) {
      const draft = plan(space, text, codex.id);
      const raw = { text, memberId: codex.id, groupDefaultMemberId: codex.id, groupMembers: draft.addresses };
      const result = resolveGroupTargets(space, prepare(space, raw));
      assert.deepEqual(result.memberTexts, draft.memberTexts);
      const forged = prepare(space, { ...raw, text: text.replace(/\/(goal|plan|ssh)/, "/swarm") });
      assert.throws(() => resolveGroupTargets(space, forged), /swarm/);
    }
  }
});

test("metadata and image intake use the same submitted text as group dispatch", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mh-group-route-"));
  const forbidden = () => { throw new Error("synthetic test never starts an engine"); };
  const relay = createRelay({
    dataDir: path.join(root, "data"), libraryHome: root, skillRoots: [], mcpSources: [], integrationEnv: {},
    resolveEngines: () => [], createCodex: forbidden, createGrok: forbidden, modelSourceVault: createMemoryVault(),
    artifactTimer: false, schedules: { timer: false }, projectMenu: { timer: false },
    nativeHistory: { home: root, roots: { codex: [], claude: [], pi: [], grok: [], dsh: [], kimi: [], kimi2: [] } },
    harnessScanner: { peek: () => [], scanHarnessesAsync: async () => [], status: () => ({}),
      subscribe: () => () => {}, readLocalAuthAsync: forbidden, async close() {} },
    git: { run: async () => ({ ok: false }) },
  });
  t.after(async () => {
    await relay.close();
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    assert.match(path.basename(root), /^mh-group-route-/);
    fs.rmSync(root, { recursive: true, force: true });
  });
  relay.store.state.connections.antigravity = { id: "antigravity", protocol: "acp", enabled: true, command: "never-run" };
  relay.registry.imageCapabilities = async () => ({ image: true, executionModes: ["full"] });
  const space = relay.createSpace({ name: "合成团队", mode: "free", folders: [root], members: [codex, agy] }).space;
  const [first, second] = space.members;
  const parent = relay.createSession({ project: root, spaceId: space.id, memberId: first.id, engine: "codex" });
  const image = relay.addAttachment(parent.id, { name: "test.png", mime: "image/png",
    data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==" });
  const raw = { sessionId: parent.id, memberId: first.id, attachments: [image.id], clearDraft: true };
  const denied = await relay.preparePiModelMetadata(parent.id, { ...raw, text: "/swarm 检查", groupBroadcast: true, attachments: [] });
  assert.throws(() => relay.enqueueTask(denied), { code: "SWARM_MEMBER_REQUIRED" });
  await assert.rejects(relay.prepareImageInput(parent.id, { ...denied, attachments: [image.id] }), { code: "SWARM_MEMBER_REQUIRED" });
  assert.equal(parent.messages.length, 0);
  assert.deepEqual(parent.draftAttachments.map(file => file.id), [image.id]);
  const text = agy.brief + "\n\n@Agy /review 检查图片";
  const draft = plan(space, text, first.id);
  const request = await relay.preparePiModelMetadata(parent.id, { ...raw, text, groupDefaultMemberId: first.id, groupMembers: draft.addresses });
  const prepared = await relay.prepareImageInput(parent.id, request);
  const result = relay.enqueueTask(prepared);
  assert.equal(parent.messages[0].text, text);
  const tasks = result.groupTaskIds.map(id => relay.getTask(id));
  assert.deepEqual(tasks.map(task => task.memberId), [first.id, second.id]);
  assert.deepEqual(tasks.map(task => task.input.attachments.length), [1, 1]);
  assert.equal(tasks[1].input.text, "/review 检查图片");
});
