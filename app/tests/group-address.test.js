"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { plan } = require("../../v05/js/group-address");
const { resolveGroupTargets } = require("../lib/group-chat");

const members = [
  { id: "b", name: "Antigravity", engine: "antigravity" },
  { id: "a", name: "Codex", engine: "codex" },
  { id: "c", name: "设计组", engine: "claude" },
];
const space = { mode: "mention", members };
function request(text, selected = "a") {
  const draft = plan(space, text, selected);
  assert.ok(draft && !draft.error);
  return { text, memberId: draft.members[0].id, groupDefaultMemberId: selected, groupMembers: draft.addresses };
}

for (const mode of ["free", "mention"]) {
  test(mode + " routes the exact @ suffix, preserves default and honors consecutive addresses", () => {
    for (const [text, expected] of [
      ["实现地形\n再画角色，完成后让@Antigravity 审查，继续监工", [["a", "实现地形\n再画角色，完成后让"], ["b", "审查，继续监工"]]],
      ["@反重力 只验收动画", [["b", "只验收动画"]]],
      ["请＠反重力检查服务", [["b", "请检查服务"]]],
      ["@Codex @Antigravity 共同检查", [["a", "共同检查"], ["b", "共同检查"]]],
      ["前段＠设计组 审查 @codex 写测试 @反重力、@设计组 复核", [["a", "前段\n\n写测试"], ["c", "审查\n\n复核"], ["b", "复核"]]],
      ["@全体成员 一起回复", [["b", "一起回复"], ["a", "一起回复"], ["c", "一起回复"]]],
      ["@Codex 实现 @全体成员 是示例", [["a", "实现 @全体成员 是示例"]]],
    ]) {
      const result = resolveGroupTargets({ mode, members }, request(text));
      assert.deepEqual([...result.memberTexts], expected, text);
      assert.deepEqual(result.targets.map(m => m.id), expected.map(([id]) => id));
      assert.equal(result.defaultMemberId, "a");
    }
  });
}

test("code, quoted examples, addresses, file references and commands don't cause a silent second delivery", () => {
  for (const text of [
    "邮箱 x@Antigravity.dev", "abc@Antigravity 检查", "示例 @Antigravity.ts", "查看 @Antigravity/test.md",
    "用户 @Unknown 调试", "测试 @Antigravity2", "测试 @全体成员", "示例\n> @反重力 审查",
    "示例\n    @反重力 审查", "~~~text\n@反重力 审查\n~~~", "示例\n```js\n@Codex",
    "示例 `@反重力 审查`", "/swarm 请考虑 @Codex", "／team-new @Antigravity",
  ]) assert.equal(plan(space, text, "a"), null, text);
  const example = "示例\n```\n@Antigravity 检查\n```";
  assert.deepEqual([...plan(space, example + "\n@设计组 发言", "a").memberTexts], [["a", example], ["c", "发言"]]);
  assert.match(plan(space, "甲 @反重力 ／swarm 检查", "a").error, /swarm/);
  assert.match(plan(space, "甲 @反重力", "a").error, /填写/);
  assert.equal(plan(space, "请@反重力", "a").memberTexts.get("b"), "");
  assert.match(plan(space, "甲 @反重力 检查", null).error, /选择/);
});

test("a real registered name wins, ambiguous aliases do not fan out", () => {
  const other = { id: "d", name: "二号", engine: "antigravity" };
  const draft = "@反重力 检查";
  assert.match(plan({ ...space, members: [...members, other] }, draft, "a").error, /唯一/);
  const direct = { ...space, members: [...members, { ...other, name: "反重力", engine: "codex" }] };
  assert.deepEqual([...plan(direct, draft, "a").memberTexts], [["d", "检查"]]);
});

test("revalidate the address boundaries, membership and recipient order against the current space", () => {
  const valid = request("前段 @反重力审核交互");
  const denied = fn => assert.throws(fn, err => [400, 409].includes(err.statusCode));
  const swapped = { ...space, members: members.map(m => m.id === "b" ? { ...m, name: "反重力审" } : m) };
  denied(() => resolveGroupTargets(swapped, valid));
  const otherEngine = { ...space, members: members.map(m => m.id === "a" ? { ...m, engine: "pi" } : m) };
  denied(() => resolveGroupTargets(otherEngine, valid));
  denied(() => resolveGroupTargets({ ...space, members: members.slice(1) }, valid));
  for (const patch of [
    { text: "前段 @反重力 /swarm 画图" }, { groupBroadcast: true }, { memberId: "b" },
    { groupDefaultMemberId: "unknown" }, { groupMembers: valid.groupMembers.slice().reverse() },
    { groupMembers: ["a", "b"] }, { groupMembers: [{ id: "a", at: [0, 0] }] },
  ]) denied(() => resolveGroupTargets(space, { ...valid, ...patch }));
  const legacy = resolveGroupTargets(space, { text: valid.text, memberId: "a" });
  assert.deepEqual(legacy.targets.map(m => m.id), ["a"]);
  assert.equal(legacy.memberTexts, undefined);
});

test("sibling titles in the same split turn cannot leak a different assignment through live activity", () => {
  const { collectLiveDirectoryActivity } = require("../lib/group-chat");
  const currentSession = { id: "first", project: "C:/synthetic" };
  const second = { id: "other", title: "another task", project: currentSession.project,
    messages: [{ id: "msg", groupTurn: { roundId: "r" } }] };
  const input = { jobs: [{ sessionId: second.id, agentMsgId: "msg" }], sessions: { other: second }, currentSession };
  assert.equal(collectLiveDirectoryActivity(input).length, 1);
  assert.equal(collectLiveDirectoryActivity({ ...input, splitRoundId: "r" }).length, 0);
});
