"use strict";

const path = require("node:path");

function failure(message, statusCode = 400) {
  return Object.assign(new Error(message), { statusCode });
}
function pathKey(value) {
  if (!value || !path.isAbsolute(value)) return "";
  const normalized = path.resolve(value);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}
function registeredProject(relay, directory) {
  const key = pathKey(directory);
  return key && relay.listProjects().projects.find(item =>
    !item.archived && !item.trashedAt && !item.purgedAt && pathKey(item.path) === key);
}
function applyDefaultPrompt(relay, directory, turn, promptText) {
  if (turn.nativeCommand || turn.command) return promptText;
  const project = registeredProject(relay, directory);
  const bindings = [];
  if (project) bindings.push({ scope: "project", projectId: project.id });
  if (turn.personalDefaults) bindings.push({ scope: "user" });
  for (const binding of bindings) {
    let item;
    try { item = relay.readMhResource({ ...binding, kind: "prompts", name: "default" }).item; }
    catch (error) {
      if (error.statusCode === 404 || error.code === "ENOENT") continue;
      throw error;
    }
    const body = item.content.trim().replace(/\r\n/g, "\n");
    if (!body) continue;
    if (body.includes("\0")) throw failure("默认提示词文件包含无效文本，请检查 prompts/default.md");
    const content = String(turn.content || "").trim().replace(/\r\n/g, "\n");
    if (("\n" + content + "\n").includes("\n" + body + "\n")) return promptText;
    const source = binding.scope === "project" ? "项目" : "个人";
    return `[彗心${source}默认提示词，仅适用于本轮。遵循现有工具权限和审批要求，并以本轮明确任务为准。]\n${body}\n\n[本轮任务]\n${promptText}`;
  }
  return promptText;
}
function profileView(item, scope, projectId) {
  const role = item.kind === "agents";
  return {
    id: JSON.stringify([scope, projectId, item.kind, item.name]), kind: item.kind, scope, projectId,
    name: item.name, ...(role ? {} : { cmd: "/" + item.name, vars: [] }),
    desc: scope === "project" ? "当前项目 · 彗心资源库" : "个人 · 彗心资源库",
  };
}
function getResourceProfiles(relay, params = {}) {
  const get = (key) => typeof params.get === "function" ? params.get(key) : params[key];
  const requested = get("project");
  const session = get("sessionId") ? relay.getSession(get("sessionId")) : null;
  if (session && requested && pathKey(requested) !== pathKey(session.project)) {
    throw failure("会话与资源项目不匹配", 409);
  }
  const project = registeredProject(relay, session?.project || requested);
  const name = get("name"), kind = get("kind"), scope = get("scope");
  if (name != null || kind != null || scope != null) {
    if (!name || !["agents", "prompts"].includes(kind) || !["user", "project"].includes(scope)) {
      throw failure("请选择资源库中的角色或提示词");
    }
    if (scope === "project" && (!project || project.id !== get("projectId"))) {
      throw failure("此资源属于其他项目", 409);
    }
    const projectId = scope === "project" ? project.id : null;
    const { item } = relay.readMhResource({ scope, projectId, kind, name });
    const content = item.content.trim();
    if (!content) throw failure("资源文件为空");
    if (kind === "agents" && content.length > 4000) throw failure("角色说明最多 4000 个字符，请缩短资源文件后重试");
    return { ...profileView(item, scope, projectId), revision: item.revision,
      ...(kind === "agents" ? { brief: content } : { prompt: content }) };
  }
  const scopes = [{ scope: "user", projectId: null }];
  if (project) scopes.unshift({ scope: "project", projectId: project.id });
  const profiles = { roles: [], prompts: [] };
  for (const binding of scopes) {
    for (const [kindName, target] of [["prompts", profiles.prompts], ["agents", profiles.roles]]) {
      const { items } = relay.listMhResources({ ...binding, kind: kindName });
      for (const item of items) target.push(profileView(item, binding.scope, binding.projectId));
    }
  }
  return profiles;
}

module.exports = { getResourceProfiles, applyDefaultPrompt };
