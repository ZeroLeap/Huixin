"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { atomicJson } = require("./store-persistence");

const MAX_FOLDERS = 32;
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
function fail(statusCode, message) { return Object.assign(new Error(message), { statusCode }); }
function samePath(a, b) { return path.relative(a, b) === ""; }
function within(root, file) {
  const relative = path.relative(root, file);
  return !relative || relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
}

function attachSkillFolders(relay, options) {
  const dataDir = path.resolve(options.dataDir);
  const registry = path.join(dataDir, "skill-folders.json");
  let pickerOpen = false;
  function list() {
    let result;
    try { result = JSON.parse(fs.readFileSync(registry, "utf8")); }
    catch (error) {
      if (error.code === "ENOENT") return [];
      throw fail(409, "技能来源目录清单读取失败");
    }
    if (!Array.isArray(result) || result.length > MAX_FOLDERS || result.some(row => !row ||
      !ID.test(row.id) || typeof row.path !== "string" || !path.isAbsolute(row.path))) {
      throw fail(409, "技能来源目录清单格式无效");
    }
    return result;
  }
  function save(folders) {
    fs.mkdirSync(dataDir, { recursive: true });
    atomicJson(registry, folders, fs, randomUUID());
    relay.invalidateCapabilityCatalog?.();
    return { folders };
  }
  function safeRoot(dir) {
    const actual = fs.realpathSync(dir);
    if (samePath(path.parse(actual).root, actual) || within(dataDir, actual) || within(actual, dataDir)) {
      throw fail(400, "请选择单独存放技能的目录");
    }
    if (!fs.statSync(actual).isDirectory()) throw fail(400, "技能来源必须是目录");
    return actual;
  }
  relay.listSkillFolders = () => ({ folders: list() });
  relay.customSkillRoots = () => list().flatMap(row => {
    // A previously selected path may later be replaced with a junction.
    // Keep the registration visible, but never follow it to another location.
    try {
      if (!samePath(row.path, safeRoot(row.path))) return [];
    } catch (error) {
      if (["ENOENT", "ENOTDIR", "EACCES", "EPERM", "ELOOP"].includes(error.code) || error.statusCode === 400) return [];
      throw error;
    }
    return [{ source: "mh-custom-" + row.id, label: "自定义 · " + path.basename(row.path), dir: row.path }];
  });
  relay.chooseSkillFolder = async body => {
    if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length) throw fail(400, "请从本机目录选择器添加来源");
    if (pickerOpen) throw fail(409, "请完成已打开的目录选择");
    pickerOpen = true;
    try {
      const result = await relay.browseFolder();
      if (result.error) throw fail(400, result.error);
      const folders = list();
      if (!result.path) return { folders, cancelled: true };
      if (!path.isAbsolute(result.path)) throw fail(400, "请选择本机绝对路径");
      const selected = safeRoot(result.path);
      if (folders.some(folder => samePath(folder.path, selected))) return { folders };
      if (folders.length >= MAX_FOLDERS) throw fail(400, "自定义技能来源最多 32 个");
      return save([...folders, { id: randomUUID(), path: selected }]);
    } finally { pickerOpen = false; }
  };
  relay.removeSkillFolder = body => {
    if (!body || Object.keys(body).length !== 1 || !ID.test(body.id)) throw fail(400, "技能来源标识无效");
    const folders = list();
    if (!folders.some(folder => folder.id === body.id)) return { folders };
    return save(folders.filter(folder => folder.id !== body.id));
  };
}

module.exports = { attachSkillFolders };
