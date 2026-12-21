"use strict";

const { randomUUID } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { atomicJson } = require("./store-persistence");
const { createPanelTerminals } = require("./panel-workspace-terminals");

const templates = {
  blank: ["新建页面", ""],
  todo: ["待办事项清单", "- [ ] "],
  project: ["项目跟踪表", "| 事项 | 负责人 | 进度 | 截止日期 |\n| --- | --- | --- | --- |\n|  |  |  |  |"],
  weekly: ["周报", "## 本周进展\n\n\n## 下周计划\n\n\n## 需要协助\n"],
  feedback: ["反馈跟踪表", "| 反馈 | 提交人 | 处理状态 | 跟进记录 |\n| --- | --- | --- | --- |\n|  |  |  |  |"],
};
const templateList = Object.entries(templates).map(([id, [title]]) => ({ id, title }));
const fault = (statusCode, message) => Object.assign(new Error(message), { statusCode });

function validateKeys(body, allowed) {
  if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some(key => !allowed.includes(key))) throw fault(400, "工作台参数无效");
}
function summary({ id, title, revision, updatedAt }) { return { id, title, revision, updatedAt }; }
function createPanelWorkspace({ dataDir, getSession, assertWritable, terminalOptions }) {
  const terminals = createPanelTerminals(terminalOptions);

  function pages(session, method, id, body) {
    const dir = path.join(dataDir, "panel-pages");
    const dirStat = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (dirStat && (dirStat.isSymbolicLink() || !dirStat.isDirectory())) throw fault(409, "页面目录无效");
    const filename = path.join(dir, session.id + ".json");
    const st = fs.lstatSync(filename, { throwIfNoEntry: false });
    if (st && (!st.isFile() || st.nlink !== 1 || st.size > 8 * 1024 * 1024)) throw fault(409, "页面存档无效");
    let existing = [];
    if (st) {
      const json = fs.readFileSync(filename, "utf8");
      try { existing = JSON.parse(json); } catch { throw fault(409, "页面存档损坏"); }
    }
    if (!Array.isArray(existing) || existing.length > 64 || existing.some(page => !page || typeof page.id !== "string" || typeof page.content !== "string" || !Number.isSafeInteger(page.revision))) throw fault(409, "页面存档损坏");
    const current = id && existing.find(page => page.id === id);
    if (id && !current) throw fault(404, "页面不存在");
    if (method === "GET") {
      return { status: 200, body: id ? { ...current } : { pages: existing.map(summary), templates: templateList } };
    }
    function commit(next) {
      assertWritable?.();
      // Keep the revision check and the atomic rename within the same writer turn.
      if (!dirStat) fs.mkdirSync(dir, { mode: 0o700 });
      atomicJson(filename, next, fs, randomUUID());
    }
    const creating = !id && method === "POST";
    const deleting = Boolean(id) && method === "DELETE";
    if (!creating && !deleting && !(id && method === "PUT")) throw fault(405, "页面操作不支持此请求方法");
    validateKeys(body, deleting ? ["expectedRevision"] : creating ? ["title", "content", "template"] : ["title", "content", "expectedRevision"]);
    if (!creating && !Number.isSafeInteger(body.expectedRevision)) throw fault(400, "操作需要页面版本");
    if (!creating && body.expectedRevision !== current.revision) throw fault(409, "页面已有其他修改，请重新打开并合并草稿");
    if (deleting) {
      commit(existing.filter(page => page.id !== id));
      return { status: 200, body: { deleted: true, id } };
    }
    const template = Object.hasOwn(body, "template") ? body.template : "blank";
    if (typeof template !== "string" || !Object.hasOwn(templates, template)) throw fault(400, "页面模板不存在");
    const [defaultTitle, defaultContent] = templates[template];
    const title = Object.hasOwn(body, "title") ? body.title : creating ? defaultTitle : current.title;
    const content = Object.hasOwn(body, "content") ? body.content : creating ? defaultContent : current.content;
    if (typeof title !== "string" || !title.trim() || title.length > 160 || /[\x00-\x1f\x7f]/.test(title)) throw fault(400, "标题应为 1 至 160 个字符");
    if (typeof content !== "string") throw fault(400, "页面正文需要文本");
    if (Buffer.byteLength(content) > 256 * 1024) throw fault(413, "单个页面最多 256 KiB");
    if (creating && existing.length >= 64) throw fault(409, "每个对话最多 64 个页面");
    const page = { id: id || randomUUID(), title: title.trim(), content, revision: (current?.revision || 0) + 1, updatedAt: new Date().toISOString() };
    const next = creating ? [...existing, page] : existing.map(p => p.id === id ? page : p);
    if (next.reduce((total, p) => total + Buffer.byteLength(p.content), 0) > 1024 * 1024) throw fault(413, "对话页面总量已超过 1 MiB");
    commit(next);
    return { status: creating ? 201 : 200, body: page };
  }

  return {
    async dispatch({ method, pathname, body = {} }) {
      if (method === "GET") validateKeys(body, []);
      const match = /^\/api\/sessions\/([a-zA-Z0-9_-]{1,160})\/panel\/(pages|terminals)(?:\/([a-zA-Z0-9_-]{1,80}))?$/.exec(pathname);
      if (!match || ["__proto__", "constructor", "prototype"].includes(match[1])) throw fault(404, "工作台路径不存在");
      const session = getSession(match[1]);
      if (!session || session.id !== match[1]) throw fault(404, "对话不存在");
      if (match[2] === "pages") return pages(session, method, match[3], body);
      if (method === "DELETE") validateKeys(body, []);
      return terminals.dispatch(session, method, match[3], body, validateKeys);
    },
    closeSession: terminals.closeSession,
    hasTerminals: terminals.hasTerminals,
    close: terminals.close,
  };
}
module.exports = { createPanelWorkspace };
