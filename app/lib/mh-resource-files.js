"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createHash, randomUUID } = require("node:crypto");
const { revealProject } = require("./project-reveal");
const { acquireDataOwnership, LOCK_NAME, CLAIM_NAME } = require("./store-ownership");

const kinds = ["skills", "agents", "prompts", "mcp"];
const maxBytes = 256 * 1024;
const maxEntries = 4096;
const token = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const reserved = /^(?:con|prn|nul|aux|com[1-9]|lpt[1-9])$/i;
const fail = (statusCode, message) => Object.assign(new Error(message), { statusCode });
const huixinUserRoot = (options = {}) => path.join(options.libraryHome || os.homedir(), ".huixin");
const huixinProjectRoot = project => path.join(project, ".huixin");
const mhUserRoot = (options = {}) => path.join(options.libraryHome || os.homedir(), ".mh");
const mhProjectRoot = project => path.join(project, ".mh");

function validName(name, kind) {
  if (typeof name !== "string" || reserved.test(name)) return false;
  if (kind === "agents" || kind === "prompts") return name.normalize("NFC") === name && /^[\p{L}\p{N}][\p{L}\p{N}\p{M}_-]{0,63}$/u.test(name);
  return token.test(name);
}
function checkKind(kind) { if (!kinds.includes(kind)) throw fail(400, "资源类型无效"); }
function checkedDirectory(dir, create) {
  let stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!stat && create) {
    try { fs.mkdirSync(dir, { mode: 0o700 }); } catch (error) { if (error.code !== "EEXIST") throw error; }
    stat = fs.lstatSync(dir);
  }
  if (!stat) return false;
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw fail(409, "资源路径必须是实际目录");
  return true;
}
function locate(root, kind, name, create = false) {
  checkKind(kind);
  if (!validName(name, kind)) throw fail(400, kind === "agents" || kind === "prompts" ? "名称支持中文、字母、数字、连字符或下划线，最长 64 位" : "资源标识应为小写字母、数字、连字符或下划线，最长 64 位");
  const dir = path.join(root, kind);
  if (!checkedDirectory(root, create) || !checkedDirectory(dir, create)) return null;
  if (kind === "skills") {
    const bundle = path.join(dir, name);
    return checkedDirectory(bundle, create) ? path.join(bundle, "SKILL.md") : null;
  }
  return path.join(dir, name + (kind === "mcp" ? ".json" : ".md"));
}
function safeStat(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1) throw fail(409, "资源必须是未链接的普通文件");
  if (stat.size > maxBytes) throw fail(413, "资源正文超过 256 KiB");
  return stat;
}
function validateContent(kind, content, name) {
  if (typeof content !== "string" || !content.trim() || content.includes("\0")) throw fail(400, "资源正文须为非空文本");
  if (Buffer.byteLength(content) > maxBytes) throw fail(413, "资源正文超过 256 KiB");
  if (kind === "skills") {
    const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content);
    const declared = header && /^name:[ \t]*(.+)$/m.exec(header[1]);
    if (!declared || declared[1].trim().replace(/^(['"])(.*)\1$/, "$2") !== name || !/^description:[ \t]*\S/m.test(header[1])) {
      throw fail(400, "SKILL.md 须包含与目录一致的 name 和非空 description");
    }
  }
  if (kind === "mcp") {
    let value;
    try { value = JSON.parse(content); } catch (_) { throw fail(400, "MCP 引用须为 JSON 对象"); }
    if (!value || Object.keys(value).length !== 1 || typeof value.server !== "string" || !/^[a-zA-Z0-9_-]{1,100}$/.test(value.server)) {
      throw fail(400, 'MCP 引用只接受 {"server":"已登记服务器名"}');
    }
  }
}
function readItem(file, kind, name) {
  const stat = file && safeStat(file);
  if (!stat) return null;
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const actual = fs.fstatSync(fd);
    if (!actual.isFile() || actual.nlink !== 1 || actual.dev !== stat.dev || actual.ino !== stat.ino) throw fail(409, "资源读取时发生变化");
    const bytes = Buffer.alloc(maxBytes + 1);
    let count = 0;
    while (count < bytes.length) {
      const n = fs.readSync(fd, bytes, count, bytes.length - count, null);
      if (!n) break;
      count += n;
    }
    if (count > maxBytes) throw fail(413, "资源正文超过 256 KiB");
    const data = bytes.subarray(0, count);
    const content = data.toString("utf8");
    if (kind === "mcp") validateContent(kind, content);
    return { kind, name, path: file, content, revision: createHash("sha256").update(data).digest("hex") };
  } finally { fs.closeSync(fd); }
}
function writeRevision(root, file, kind, name, content, expectedRevision, beforeCreate) {
  // The same user library can be edited from the installed and the development
  // host. Serialize the revision check with the replacement across processes.
  for (const lockName of [LOCK_NAME, CLAIM_NAME]) safeStat(path.join(root, lockName));
  const writer = acquireDataOwnership(root);
  let item;
  try {
    const old = readItem(file, kind, name);
    if ((old?.revision ?? null) !== expectedRevision) throw fail(409, "资源版本已变化，请重新打开后合并");
    if (!old) beforeCreate?.();
    const temp = path.join(root, "." + randomUUID() + ".tmp");
    const fd = fs.openSync(temp, "wx", 0o600);
    try {
      try { fs.writeFileSync(fd, content); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      if (expectedRevision === null) {
        try { fs.linkSync(temp, file); }
        catch (error) { if (error.code === "EEXIST") throw fail(409, "同名资源已存在"); throw error; }
      } else fs.renameSync(temp, file);
    } finally { try { fs.unlinkSync(temp); } catch (error) { if (error.code !== "ENOENT") throw error; } }
    item = readItem(file, kind, name);
  } finally { writer.release(); }
  return item;
}
function attachMhResourceFiles(relay, options = {}) {
  function scopeFor(query) {
    const scope = query?.scope || "user";
    let root, legacyRoot;
    if (scope === "project") {
      const project = relay.listProjects().projects.find(p => p.id === query.projectId && !p.archived && !p.trashedAt && !p.purgedAt);
      if (!project || typeof project.path !== "string" || !path.isAbsolute(project.path)) throw fail(404, "项目未登记或不可用");
      // Dereference only the project explicitly registered in Huixin. All children
      // are then inspected beneath the canonical directory, including .huixin and legacy .mh.
      let canonical;
      try { canonical = fs.realpathSync(project.path); }
      catch (error) { if (error.code === "ENOENT") throw fail(404, "项目目录不存在"); throw error; }
      root = huixinProjectRoot(canonical);
      legacyRoot = mhProjectRoot(canonical);
    } else if (scope === "user" && !query?.projectId) {
      root = huixinUserRoot(options);
      legacyRoot = mhUserRoot(options);
    } else throw fail(400, "资源范围无效");
    const parent = path.dirname(root);
    if (!checkedDirectory(parent, false)) throw fail(404, "资源目录的上级目录不存在");
    if (path.relative(parent, fs.realpathSync(parent)) !== "") throw fail(409, "不能通过目录链接访问资源");
    return { root, legacyRoot, scope, projectId: scope === "project" ? query.projectId : null };
  }
  const publicLocation = location => ({ root: location.root, scope: location.scope, projectId: location.projectId });
  function scanRoot(root, queryKind, seen, items) {
    let partial = false;
    if (!checkedDirectory(root, false)) return partial;
    for (const kind of queryKind ? [queryKind] : kinds) {
      const dir = path.join(root, kind);
      if (!checkedDirectory(dir, false)) continue;
      const stream = fs.opendirSync(dir);
      try {
        let entry, visited = 0;
        while ((entry = stream.readSync())) {
          if (++visited > maxEntries) { partial = true; break; }
          const ext = kind === "mcp" ? ".json" : ".md";
          if (kind === "skills" ? !entry.isDirectory() : !entry.isFile() || !entry.name.endsWith(ext)) continue;
          const name = kind === "skills" ? entry.name : entry.name.slice(0, -ext.length);
          if (!validName(name, kind)) continue;
          const key = kind + "\0" + name;
          if (seen.has(key)) continue;
          const file = locate(root, kind, name);
          try {
            if (file && safeStat(file)) {
              seen.add(key);
              items.push({ kind, name, path: file });
            }
          }
          catch (error) { if (![409, 413].includes(error.statusCode)) throw error; }
        }
      } finally { stream.closeSync(); }
    }
    return partial;
  }
  relay.listMhResources = (query = {}) => {
    const location = scopeFor(query);
    const items = [];
    const seen = new Set();
    if (query.kind) checkKind(query.kind);
    const primaryPartial = scanRoot(location.root, query.kind, seen, items);
    const legacyPartial = scanRoot(location.legacyRoot, query.kind, seen, items);
    return { ...publicLocation(location), items: items.sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name)), partial: primaryPartial || legacyPartial };
  };
  relay.readMhResource = query => {
    const location = scopeFor(query);
    const primary = readItem(locate(location.root, query.kind, query.name), query.kind, query.name);
    const item = primary || readItem(locate(location.legacyRoot, query.kind, query.name), query.kind, query.name);
    if (!item) throw fail(404, "资源不存在");
    return { ...publicLocation(location), item };
  };
  relay.writeMhResource = query => {
    const location = scopeFor(query);
    const { kind, name, content, expectedRevision } = query;
    checkKind(kind);
    validateContent(kind, content, name);
    if (expectedRevision !== null && !(typeof expectedRevision === "string" && /^[a-f0-9]{64}$/.test(expectedRevision))) throw fail(400, "创建时须传空版本，修改时须提供读取到的版本");
    let targetRoot = location.root;
    if (expectedRevision !== null) {
      const primaryExisting = readItem(locate(location.root, kind, name), kind, name);
      if (!primaryExisting) {
        const legacyExisting = readItem(locate(location.legacyRoot, kind, name), kind, name);
        if (legacyExisting) targetRoot = location.legacyRoot;
      }
    }
    const file = locate(targetRoot, kind, name, true);
    const item = writeRevision(targetRoot, file, kind, name, content, expectedRevision);
    relay.invalidateCapabilityCatalog?.();
    return { ...publicLocation(location), root: targetRoot, item };
  };
  relay.revealMhResources = async query => {
    const location = scopeFor(query);
    checkedDirectory(location.root, true);
    return revealProject({ path: location.root }, options.projectReveal);
  };
  relay.listSessionResourceAttachments = sessionId => {
    const session = relay.getSession(sessionId);
    const items = [];
    for (const entry of relay.getSessionAttachmentLifecycle(session.id)) {
      if (entry.fileState !== "stored" || !/^a_[a-f0-9]{16}$/.test(entry.id)) continue;
      const stored = relay.files.get(entry.id);
      if (stored?.sessionId !== session.id || stored.id !== entry.id) continue;
      items.push({ id: entry.id, name: stored.name, bytes: stored.bytes, download: "/api/files/" + encodeURIComponent(entry.id) });
    }
    return { sessionId: session.id, items };
  };
}

module.exports = { attachMhResourceFiles, huixinUserRoot, huixinProjectRoot, mhUserRoot, mhProjectRoot, checkedDirectory, safeStat, readItem, writeRevision };
