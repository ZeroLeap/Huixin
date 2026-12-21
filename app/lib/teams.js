"use strict";

/*
 * 团队模板（settings.teams）展开为工作流步骤。
 * 规则（前后端一致）：
 *   每步 text = instruction 非空 ? `${instruction}\n\n用户任务：\n${prompt}` : prompt
 *   instruction / prompt 先去掉首尾空白；engine、role、model、effort、executionMode 原样取自模板步骤。
 */

const TEAM_TASK_LABEL = "用户任务：";

function memberSpaces(spaces, memberId) {
  return Object.values(spaces || {}).filter(space => space.members?.some(member => member.id === memberId));
}

function findTeam(settings, teamId) {
  const id = String(teamId == null ? "" : teamId).trim();
  if (!id) return null;
  const teams = settings && Array.isArray(settings.teams) ? settings.teams : [];
  return teams.find((team) => team && team.id === id) || null;
}

function composeTeamStepText(instruction, prompt) {
  const ins = String(instruction == null ? "" : instruction).trim();
  const task = String(prompt == null ? "" : prompt).trim();
  if (!ins) return task;
  if (!task) return ins;
  return `${ins}\n\n${TEAM_TASK_LABEL}\n${task}`;
}

function expandTeamSteps(team, prompt) {
  const steps = team && Array.isArray(team.steps) ? team.steps : [];
  return steps.map((step) => ({
    engine: step.engine,
    ...(step.memberId ? { memberId: step.memberId } : {}),
    ...(step.memberId && step.memberSpaceId ? { memberSpaceId: step.memberSpaceId } : {}),
    ...(step.requirements ? { requirements: step.requirements } : {}),
    role: step.role || "",
    group: step.group || null,
    title: "",
    model: step.model || null,
    sourceConnectionId: step.sourceConnectionId || null,
    sourceConnectionRevision: step.sourceConnectionRevision || null,
    accountConnectionId: step.accountConnectionId || null,
    effort: step.effort || null,
    executionMode: step.executionMode || null,
    text: composeTeamStepText(step.instruction, prompt),
  }));
}

module.exports = {
  TEAM_TASK_LABEL,
  memberSpaces,
  findTeam,
  composeTeamStepText,
  expandTeamSteps,
};
