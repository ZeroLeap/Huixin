"use strict";

const fs = require("node:fs"), path = require("node:path");
const {canonical} = require("./project-menu");
const fail = (statusCode, code, message) => Object.assign(new Error(message), {statusCode, code});

function existingDirectory(directory) {
  try { if (fs.statSync(directory).isDirectory()) return; } catch (_) {}
  throw fail(400,"DEFAULT_PROJECT_UNAVAILABLE","配置的默认项目目录不存在或不可访问，请先修正默认项目设置");
}

function fallbackDirectory(dataDir) {
  const root = path.resolve(dataDir), directories = [path.join(root,"workspaces"),path.join(root,"workspaces","default")];
  let realRoot;
  try {
    const declared = fs.lstatSync(root);
    realRoot = fs.realpathSync(root);
    if ((!declared.isDirectory() && !declared.isSymbolicLink()) || !fs.statSync(realRoot).isDirectory()) throw new Error("not_directory");
  } catch (_) { throw fail(409,"DEFAULT_WORKSPACE_UNSAFE","默认项目存储目录不存在或不可访问"); }
  for (const [index,directory] of directories.entries()) {
    let stat;
    try { stat = fs.lstatSync(directory); }
    catch (error) {
      if (error.code !== "ENOENT") throw fail(409,"DEFAULT_WORKSPACE_UNSAFE","默认项目存储目录不存在或不可访问");
      try { fs.mkdirSync(directory,{mode:0o700}); stat = fs.lstatSync(directory); }
      catch (_) { throw fail(409,"DEFAULT_WORKSPACE_UNAVAILABLE","无法创建默认项目目录"); }
    }
    let resolved;
    try { resolved = fs.realpathSync(directory); } catch (_) {}
    const expected = path.join(realRoot,"workspaces",...(index === 1 ? ["default"] : []));
    if (!stat.isDirectory() || stat.isSymbolicLink() || canonical(resolved) !== canonical(expected)) throw fail(409,"DEFAULT_WORKSPACE_UNSAFE","默认项目目录包含不安全的链接或路径");
  }
  return directories[1];
}

function attachDefaultWorkspace(relay) {
  relay.defaultWorkspaceInfo = function defaultWorkspaceInfo() {
    const configured = relay.store.state.settings.defaultProject;
    const hasDefault = configured !== null && configured !== undefined && configured !== "";
    if (hasDefault && (typeof configured !== "string" || !configured.trim() || !path.isAbsolute(configured.trim()))) throw fail(400,"DEFAULT_PROJECT_INVALID","配置的默认项目必须是有效的绝对目录，请先修正默认项目设置");
    const candidate = hasDefault ? path.resolve(configured.trim()) : path.resolve(relay.store.dataDir,"workspaces","default");
    return {workingDirectory:candidate,configuredDefault:hasDefault?configured:null};
  };
  relay.ensureDefaultWorkspace = function ensureDefaultWorkspace() {
    const {workingDirectory:candidate,configuredDefault:configured} = relay.defaultWorkspaceInfo();
    const hasDefault = configured !== null;
    relay.assertProjectContentAvailable?.(candidate);
    const existing = Object.values(relay.store.state.projects || {}).find(project => canonical(project?.path) === canonical(candidate));
    if (existing?.archived || existing?.trashedAt || existing?.purgedAt) throw fail(409,"DEFAULT_PROJECT_UNAVAILABLE","默认项目已归档或正在回收站中，请先明确恢复该项目");
    if (existing?.directoryIdentity) relay.assertSessionProjectReady?.({project:candidate});
    if (hasDefault) existingDirectory(candidate);
    const workingDirectory = hasDefault ? candidate : fallbackDirectory(relay.store.dataDir);
    const project = existing || relay.createProject({path:workingDirectory,...(!hasDefault?{label:"默认项目"}:{})});
    return {project,workingDirectory:project.path,configuredDefault:hasDefault?configured:null};
  };
}

module.exports = {attachDefaultWorkspace};
