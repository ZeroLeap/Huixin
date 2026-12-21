"use strict";

const fs = require("node:fs/promises");
const { constants } = require("node:fs");
const path = require("node:path");
const { randomUUID, createHash } = require("node:crypto");
const { acquireDataOwnership, LOCK_NAME, CLAIM_NAME } = require("./store-ownership");
const { buildGraph } = require("./knowledge-vault-graph");

const MAX_NOTE = 1024 * 1024;
const MAX_TOTAL_BYTES = 64 * MAX_NOTE;
const MAX_ENTRIES = 16000;
const VAULT_ID = /^[a-f0-9]{32}$/;
const error = (statusCode, message) => Object.assign(new Error(message), { statusCode });
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const local = { id: "local", name: "本地知识库", mode: "local" };
const publicVault = ({ id, name, mode }) => ({ id, name, mode });

function safeSegment(part) {
  return part && part.length <= 255 && !part.startsWith(".") && !/[. ]$/.test(part)
    && !/[<>:"|?*\\/\x00-\x1f]/.test(part) && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part);
}

function noteParts(name) {
  if (typeof name !== "string" || name.length > 4096 || !/\.md$/i.test(name)) throw error(400, "需要 Markdown 相对路径");
  const parts = name.split("/");
  if (parts.length > 64 || !parts.every(safeSegment)) throw error(400, "无效的笔记路径");
  return parts;
}

async function directory(dir, create = false) {
  if (create) {
    try { await fs.mkdir(dir, { mode: 0o700 }); } catch (e) { if (e.code !== "EEXIST") throw e; }
  }
  const stat = await fs.lstat(dir);
  if (stat.isSymbolicLink() || !stat.isDirectory() || path.relative(dir, await fs.realpath(dir)) !== "") {
    throw error(409, "目录不存在或已被链接替换");
  }
  return dir;
}

async function noteFile(root, name, create) {
  const parts = noteParts(name);
  let dir = await directory(root);
  for (const part of parts.slice(0, -1)) dir = await directory(path.join(dir, part), create);
  return path.join(dir, parts.at(-1));
}

function checkFile(stat, limit) {
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw error(409, "仅可访问未链接的普通文件");
  if (stat.size > limit) throw error(413, "文件超出大小限制");
}

async function readBytes(file, limit) {
  const before = await fs.lstat(file);
  checkFile(before, limit);
  const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
  try {
    const stat = await handle.stat();
    checkFile(stat, limit);
    await directory(path.dirname(file));
    if (stat.dev !== before.dev || stat.ino !== before.ino) throw error(409, "文件读取期间已变化");
    const data = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < data.length) {
      const { bytesRead } = await handle.read(data, offset, data.length - offset);
      if (!bytesRead) throw error(409, "文件读取期间已变化");
      offset += bytesRead;
    }
    const after = await handle.stat();
    if (after.size !== stat.size || after.ctimeMs !== stat.ctimeMs) throw error(409, "文件读取期间已变化");
    await directory(path.dirname(file));
    return data;
  } finally { await handle.close(); }
}

function decode(bytes) {
  try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { throw error(422, "笔记需要 UTF-8 编码"); }
}

async function scan(root) {
  let visited = 0;
  const files = [];
  async function walk(dir, prefix, depth) {
    if (depth > 64) throw error(413, "目录层数超出限制");
    await directory(dir);
    const entries = [];
    for await (const entry of await fs.opendir(dir)) {
      if (++visited > MAX_ENTRIES) throw error(413, "知识库条目超出上限");
      if (!safeSegment(entry.name) || entry.isSymbolicLink()) continue;
      const name = entry.name, relative = prefix + name;
      if (entry.isDirectory()) {
        const children = await walk(path.join(dir, name), relative + "/", depth + 1);
        entries.push({ type: "folder", path: relative, name, children });
      } else if (entry.isFile() && /\.md$/i.test(name)) {
        const stat = await fs.lstat(path.join(dir, name));
        if (!stat.isFile() || stat.nlink !== 1) continue;
        files.push(relative);
        entries.push({ type: "file", path: relative, name });
      }
    }
    return entries.sort((a, b) => a.type === b.type ? a.name.localeCompare(b.name) : a.type === "folder" ? -1 : 1);
  }
  const tree = await walk(root, "", 0);
  return { tree, files: files.sort() };
}

function budgetedReader(root) {
  let bytes = 0;
  return async name => {
    const data = await readBytes(await noteFile(root, name, false), MAX_NOTE);
    bytes += data.length;
    if (bytes > MAX_TOTAL_BYTES) throw error(413, "索引或导入的 Markdown 正文超过 64 MiB");
    return data;
  };
}

async function acquireWriter(root) {
  await directory(root);
  for (const marker of [LOCK_NAME, CLAIM_NAME]) {
    try { checkFile(await fs.lstat(path.join(root, marker)), 4096); }
    catch (e) { if (e.code !== "ENOENT") throw e; }
  }
  return acquireDataOwnership(root);
}

async function saveNote(root, { path: name, content, expectedRevision }) {
  noteParts(name);
  if (typeof content !== "string" || content.includes("\0") || !(expectedRevision === null || typeof expectedRevision === "string" && /^[a-f0-9]{64}$/.test(expectedRevision))) {
    throw error(400, "须提供笔记正文及读取版本；新建时版本为 null");
  }
  const bytes = Buffer.from(content);
  if (bytes.toString("utf8") !== content) throw error(400, "笔记正文包含无效的 Unicode 字符");
  if (bytes.length > MAX_NOTE) throw error(413, "笔记超过 1 MiB");
  const owner = await acquireWriter(root);
  try {
    const file = await noteFile(root, name, expectedRevision === null);
    const temp = path.join(path.dirname(file), ".mh-note-" + randomUUID());
    const handle = await fs.open(temp, "wx", 0o600);
    try {
      try { await handle.writeFile(bytes); await handle.sync(); } finally { await handle.close(); }
      await directory(path.dirname(file));
      owner.assertCurrent();
      if (expectedRevision === null) {
        try { await fs.link(temp, file); }
        catch (e) { if (e.code === "EEXIST") throw error(409, "笔记已存在"); throw e; }
      } else {
        let current;
        try { current = digest(await readBytes(file, MAX_NOTE)); }
        catch (e) { if (e.code !== "ENOENT") throw e; }
        if (current !== expectedRevision) throw error(409, "笔记版本已变化，请重新加载");
        if (process.platform !== "win32") await fs.chmod(temp, (await fs.lstat(file)).mode & 0o777);
        await fs.rename(temp, file);
      }
    } finally { await fs.unlink(temp).catch(e => { if (e.code !== "ENOENT") throw e; }); }
    return { note: { path: name, content, revision: digest(bytes) } };
  } finally { owner.release(); }
}

function within(outer, inner) {
  const relative = path.relative(outer, inner);
  return !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep);
}

function createKnowledgeVault({ dataDir }) {
  if (!path.isAbsolute(dataDir)) throw new TypeError("knowledge vault dataDir must be absolute");
  const base = path.join(dataDir, "knowledge-vaults");

  async function prepare() {
    await directory(dataDir, true);
    await directory(base, true);
  }
  function registrationDir(id) {
    if (typeof id !== "string" || !VAULT_ID.test(id)) throw error(400, "无效的 Vault 标识");
    return path.join(base, id);
  }
  async function archived(id) {
    if (id === "local") return false;
    try { await directory(path.join(registrationDir(id), ".archived")); return true; }
    catch (e) { if (e.code === "ENOENT") return false; throw e; }
  }
  async function record(id) {
    if (id === "local") return local;
    const dir = await directory(registrationDir(id));
    const bytes = await readBytes(path.join(dir, "vault.json"), 16384);
    let row;
    try { row = JSON.parse(decode(bytes)); } catch { throw error(409, "Vault 登记信息损坏"); }
    if (row?.id !== id || typeof row.name !== "string" || !["mount", "import"].includes(row.mode)
        || row.mode === "mount" && (typeof row.path !== "string" || !path.isAbsolute(row.path))) throw error(409, "Vault 登记信息无效");
    return row;
  }
  async function rootFor(id) {
    const row = await record(id);
    if (row.mode === "local") return directory(path.join(base, "local"), true);
    if (await archived(id)) throw error(404, "Vault 已从列表移除");
    if (row.mode === "import") return directory(path.join(base, row.id, "notes"));
    return directory(row.path);
  }
  async function list(includeArchived) {
    const vaults = [];
    for await (const entry of await fs.opendir(base)) {
      if (VAULT_ID.test(entry.name) && entry.isDirectory() && await archived(entry.name) === includeArchived) vaults.push(publicVault(await record(entry.name)));
    }
    vaults.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
    if (!includeArchived) vaults.unshift(local);
    return { vaults };
  }
  async function withRegistration(id, action) {
    // A registered vault may be offline. Lock MH's registration, never the
    // source folder, while removing or restoring its entry.
    const owner = await acquireWriter(registrationDir(id));
    try { return await action(); } finally { owner.release(); }
  }
  async function setArchived(id, target) {
    if (id === "local") throw error(400, "本地知识库是固定入口");
    return withRegistration(id, async () => {
      const row = await record(id);
      if (await archived(id) !== target) {
        const marker = path.join(registrationDir(id), ".archived");
        if (target) await fs.mkdir(marker, { mode: 0o700 });
        else {
          await directory(row.mode === "mount" ? row.path : path.join(registrationDir(id), "notes"));
          await fs.rmdir(marker);
        }
      }
      return { vault: publicVault(row), archived: target };
    });
  }
  async function write(q) {
    const action = async () => saveNote(await rootFor(q.vaultId), q);
    return q.vaultId === "local" ? action() : withRegistration(q.vaultId, action);
  }
  async function register(input) {
    if (!["import", "mount"].includes(input.mode) || typeof input.path !== "string" || !path.isAbsolute(input.path)
        || /^[\\/]{2}/.test(input.path) || input.path.includes("\0") || input.path.length > 4096) throw error(400, "请选择本地 Vault 目录和挂载或导入方式");
    const source = path.resolve(input.path);
    if (source === path.parse(source).root || within(source, base) || within(base, source)) throw error(400, "请选择独立的 Vault 目录");
    await directory(source);
    const id = input.mode === "mount" ? digest(process.platform === "win32" ? source.toLowerCase() : source).slice(0, 32) : randomUUID().replaceAll("-", "");
    const row = { id, name: path.basename(source), mode: input.mode };
    if (input.mode === "mount") row.path = source;
    const stage = await fs.mkdtemp(path.join(base, ".register-"));
    try {
      if (input.mode === "import") {
        const destination = await directory(path.join(stage, "notes"), true);
        const { tree } = await scan(source);
        const read = budgetedReader(source);
        async function copy(entries) {
          for (const entry of entries) {
            if (entry.type === "folder") {
              await directory(path.join(destination, entry.path), true);
              await copy(entry.children);
            } else {
              const bytes = await read(entry.path);
              await fs.writeFile(path.join(destination, entry.path), bytes, { mode: 0o600, flag: "wx" });
            }
          }
        }
        await copy(tree);
      }
      await fs.writeFile(path.join(stage, "vault.json"), JSON.stringify(row), { mode: 0o600, flag: "wx" });
      try { await fs.rename(stage, path.join(base, id)); }
      catch (e) {
        if (input.mode !== "mount" || !["EEXIST", "ENOTEMPTY", "EPERM"].includes(e.code)) throw e;
        const existing = await record(id);
        if (existing.mode !== "mount" || path.relative(existing.path, source) !== "") throw error(409, "Vault 标识冲突");
        await setArchived(id, false);
      }
      return { vault: publicVault(row) };
    } finally { await fs.rm(stage, { recursive: true, force: true }); }
  }
  async function graph(root) {
    const { files } = await scan(root);
    const read = budgetedReader(root);
    return buildGraph(files, async name => decode(await read(name)));
  }
  const routes = {
    "GET /api/memory/vaults": [[], () => list(false)],
    "POST /api/memory/vaults": [["path", "mode"], register],
    "GET /api/memory/vaults/archived": [[], () => list(true)],
    "POST /api/memory/vaults/remove": [["vaultId"], q => setArchived(q.vaultId, true)],
    "POST /api/memory/vaults/restore": [["vaultId"], q => setArchived(q.vaultId, false)],
    "GET /api/memory/vaults/tree": [["vaultId"], async q => ({ tree: (await scan(await rootFor(q.vaultId))).tree })],
    "GET /api/memory/vaults/graph": [["vaultId"], async q => graph(await rootFor(q.vaultId))],
    "GET /api/memory/vaults/backlinks": [["vaultId", "path"], async q => {
      noteParts(q.path);
      const { nodes, edges } = await graph(await rootFor(q.vaultId));
      if (!nodes.some(node => node.id === q.path)) throw error(404, "找不到笔记");
      return { backlinks: edges.filter(e => e.target === q.path).map(e => e.source), links: edges.filter(e => e.source === q.path).map(e => e.target) };
    }],
    "GET /api/memory/vaults/note": [["vaultId", "path"], async q => {
      const bytes = await readBytes(await noteFile(await rootFor(q.vaultId), q.path, false), MAX_NOTE);
      return { note: { path: q.path, content: decode(bytes), revision: digest(bytes) } };
    }],
    "POST /api/memory/vaults/note": [["vaultId", "path", "content", "expectedRevision"], write],
  };
  return {
    async dispatch(method, pathname, data = {}) {
      const route = routes[method + " " + pathname];
      if (!route) throw error(Object.keys(routes).some(key => key.endsWith(" " + pathname)) ? 405 : 404, "不支持的知识库请求");
      const [keys, action] = route;
      if (!data || typeof data !== "object" || Array.isArray(data) || Object.keys(data).length !== keys.length || !keys.every(key => Object.hasOwn(data, key))) throw error(400, "知识库请求字段无效");
      try {
        await prepare();
        return await action(data);
      } catch (e) {
        if (e.statusCode) throw e;
        if (e.code === "ENOENT") throw error(404, "找不到 Vault 目录或笔记");
        if (["EACCES", "EPERM", "EROFS"].includes(e.code)) throw error(403, "知识库文件不可访问");
        if (["EEXIST", "ELOOP", "ENOTDIR", "EBUSY"].includes(e.code)) throw error(409, "知识库文件状态已变化");
        throw e;
      }
    },
  };
}

module.exports = { createKnowledgeVault };
