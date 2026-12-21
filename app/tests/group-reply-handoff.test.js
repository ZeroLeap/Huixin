"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { explicitMemberHandoffs } = require("../lib/group-chat");

const codex = { id: "cx", name: "Codex", engine: "codex", role: "总工" };
const reviewer = { id: "ag", name: "Antigravity", engine: "antigravity", role: "审美总监" };
const members = [codex, reviewer];
const parse = (text, from = codex, roster = members) => explicitMemberHandoffs(text, roster, from.id);
const ids = (...args) => parse(...args).map(h => h.member.id);

test("V23.1 public review request names Antigravity and includes the actual checklist", () => {
  const answer = "- [模型结构检查](checks.json)\n- [改动文件清单](files.md)\n\n" +
    "**@反重力（Antigravity）请验收 V23.1**，重点检查人物穿模、树冠俯视、阵营染色、道路过渡及剩余性能波动。" +
    "不合格项继续打回。当前尚未获得你的复审结论。";
  const dispatch = parse(answer);
  assert.deepEqual(dispatch.map(h => h.member.id), ["ag"]);
  assert.match(dispatch[0].instruction, /请验收 V23\.1.*人物穿模.*剩余性能波动.*打回/);
});

test("plain public review and a return request to GPT work both ways", () => {
  assert.deepEqual(ids("@反重力（Antigravity）请验收 V23.1"), ["ag"]);
  assert.deepEqual(ids("@GPT 请修复人物穿模", reviewer), ["cx"]);
});

test("qualified requests, full-width punctuation and renamed engine members resolve by identity", () => {
  const team = [{ ...codex, name: "工程师" }, { ...reviewer, name: "美术" }];
  assert.deepEqual(ids("**@反重力（Antigravity 审美总监），V23 已交工，请按之前约定的红线开始独立验收。**", codex, team), ["ag"]);
  assert.deepEqual(ids("修复完成，请 ＠Antigravity 复审。", codex, team), ["ag"]);
  assert.deepEqual(ids("- ＠gPt（总工）请重新检查遮挡", reviewer, team), ["cx"]);
  assert.deepEqual(ids("@Codex 请接力修改", reviewer, team), ["cx"]);
  assert.deepEqual(ids("@反重力 请验收模型\n@Antigravity 请验收模型"), ["ag"]);
});

test("engine aliases never fan out, override real names, or bypass self exclusion", () => {
  const another = { id: "other", name: "美术", engine: "antigravity" };
  assert.deepEqual(ids("@反重力 请验收", codex, [...members, another]), []);
  assert.deepEqual(ids("@Antigravity 请验收", codex, [...members, another]), ["ag"]);
  assert.deepEqual(ids("@反重力 请验收", codex, [...members, { ...another, name: "反重力" }]), ["other"]);
  assert.deepEqual(ids("@反重力 请验收", reviewer), []);
  assert.deepEqual(ids("@GPT 请接手", codex), []);
  assert.deepEqual(ids("@GPT 请接手", reviewer, [...members, { ...codex, id: "cx2", name: "小助理" }]), []);
  assert.deepEqual(ids("@GPT 请接手", reviewer, [...members, { ...codex, name: "GPT" }, { ...codex, name: "gpt", id: "cx2" }]), []);
});

test("review status, negation, examples, code and unrelated addresses stay inert", () => {
  for (const text of [
    "@反重力（Antigravity）验收通过", "@反重力 复审结果如下", "@反重力 请不要验收", "@反重力 请按要求暂停验收",
    "@反重力 已收到，请先不要验收", "这次让 @反重力 请验收", "说明：\n> @反重力 请验收",
    "示例：\n**@反重力 请验收 V23.1**", "`@反重力 请验收版本`", "~~~md\n@反重力 请验收\n~~~",
    "用户@Antigravity 请验收", "@Antigravity.dev 请验收", "@全体成员 请验收", "@反重力助手 请验收"
  ]) assert.deepEqual(ids(text), [], text);
});

test("an engine alias in an observation or a longer team name cannot assign work", () => {
  const other = { id: "other", name: "质检", engine: "claude" };
  const request = s => ids(s, other, [...members, other]);
  for (const text of [
    "@GPT 复核通过。", "@反重力 检查已通过。", "@GPT 验证完成，没有发现问题。", "@GPT 完成了所有测试。",
    "@GPT review complete", "@反重力测试组 请验收", "@GPT补丁组 请验收", "@反重力（请勿启动）请验收",
    "@Codex 修复完成", "@Antigravity 检查已通过", "@Codex review complete", "@GPT（Antigravity）请接手",
  ]) assert.deepEqual(request(text), [], text);
  assert.deepEqual(request("@GPT 完成，请 @反重力 复审"), ["ag"]);
  assert.deepEqual(request("@反重力请按清单复审"), ["ag"]);
  assert.deepEqual(request("@反重力 请按约定验收"), ["ag"]);
  assert.deepEqual(request("@GPT please review the latest changes"), ["cx"]);
});

test("an inline file glob stays intact in the instruction and in the duplicate check", () => {
  const [handoff] = parse("**@反重力（Antigravity）请验收** `src/**/*.js`");
  assert.equal(handoff.instruction, "@反重力（Antigravity）请验收 `src/**/*.js`");
  assert.equal(handoff.body, "请验收 `src/**/*.js`");
});

test("a conflicting qualifier or ambiguous alias never redirects a review to a different teammate", () => {
  const notices = [];
  const check = (line, extra) => explicitMemberHandoffs(line, [...members, extra], codex.id, name => notices.push(name));
  const second = { id: "ag2", name: "美术", engine: "antigravity" };
  assert.deepEqual(check("@反重力（Antigravity）请验收 V23.1", second), []);
  assert.deepEqual(check("@反重力（Antigravity 审美总监）请验收 V23.1", { id: "other", name: "反重力", engine: "claude" }), []);
  assert.deepEqual(notices, ["反重力", "反重力"]);
  assert.equal(check("@Antigravity（反重力）请验收 V23.1", second)[0].member.id, reviewer.id);
});

test("a decorated V24 addressee is still a handoff when the public request is outside code", () => {
  const request = "**`@反重力`（Antigravity 审美总监）请复审 V24，重点检查骑兵密集交战时的遮挡、建筑细节、HUD 质感及性能原始记录。** 当前没有直接调用反重力的接口，送审材料已就绪，尚未获得其签收。";
  const [handoff] = parse(request);
  assert.equal(handoff?.member.id, reviewer.id);
  assert.match(handoff.instruction, /^@反重力（Antigravity 审美总监）请复审 V24.*性能原始记录/);
  assert.equal(handoff.body, parse(request.replaceAll("`", ""))[0].body);
  assert.deepEqual(ids("__@反重力（Antigravity 审美总监）请复审 V24__"), ["ag"]);
  assert.deepEqual(ids(request.replaceAll("**", "__")), ["ag"]);
  assert.deepEqual(ids(request.replaceAll("**", "__").replaceAll("`", "")), ["ag"]);
  assert.deepEqual(ids("**`＠GPT`** 请接手修复", reviewer), ["cx"]);
  assert.deepEqual(ids("请 ``@Antigravity`` 复审人物"), ["ag"]);
  assert.deepEqual(ids("- `@反重力`：请复审 `src/**/*.js`"), ["ag"]);
});

test("inline examples, files, generic mentions and negated review requests do not launch a task", () => {
  for (const line of [
    "`@反重力 请复审 V24`", "**`@反重力（Antigravity 审美总监）请复审 V24`**",
    "`@反重力` `请复审 V24`", "`@反重力` 复审通过", "`@反重力` 请不要复审",
    "`@反重力` 请勿接手", "`@反重力`（不需要接力）", "示例：\n`@反重力` 请复审 V24",
    "引用了 `@反重力` 请复审 V24", "> **`@反重力` 请复审 V24**", "    `@反重力` 请复审",
    "```md\n`@反重力` 请复审 V24\n```", "`@反重力.js` 请检查文件", "`@全体成员` 请复审",
    "`@Codex` 请修复遮挡", "`@反重力助手` 请接手", "`@反重力`"
  ]) assert.deepEqual(ids(line), [], line);
});

test("inline code cannot hide a negation or a contradictory target", () => {
  for (const request of [
    "`@反重力` 请 `不要` 接手", "请 `@反重力` `暂不` 验收", "`@反重力`（`Codex`）请复审 V24",
    "@反重力（`请勿投递`）请验收", "`@反重力` `不要` 请接手"
  ]) assert.deepEqual(ids(request), [], request);
});

test("outer emphasis does not consume double underscores inside a path", () => {
  const [handoff] = parse("__@反重力 请检查 `src/__tests__/a.js`__");
  assert.equal(handoff.instruction, "@反重力 请检查 `src/__tests__/a.js`");
});
