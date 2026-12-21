"use strict";

const http = require("node:http"), crypto = require("node:crypto"), path = require("node:path");
const { validateContextEvidenceParams } = require("../../probes/adapters/pi-context-evidence-tools");
const { ASK_USER } = require("./huixin-ask-user");
const { isCrossSessionTool } = require("./cross-session-collab");
const PREFIX = "mh-context-evidence:?", BODY_LIMIT = 8192, MAX_CONNECTIONS = 32, CONNECTION_IDLE_MS = 300000;
const identity = value => typeof value === "string" && value.length > 0 && value.length <= 512 && !/[\x00-\x1f\x7f]/.test(value);
const failure = (statusCode, message, code) => Object.assign(new Error(message), { statusCode, code });
const cancelled = () => failure(499, "上下文证据检索已取消", "CONTEXT_EVIDENCE_CANCELLED");
const closed = () => failure(410, "上下文证据工具连接已关闭", "CONTEXT_EVIDENCE_CLOSED");
const idle = (connection, now) => !connection.reads && !connection.calls.size && now - connection.at > CONNECTION_IDLE_MS;
// Only fixed hints may cross the resource bridge. CDP exceptions can contain
// untrusted page text, form values or an entire selector.
function browserConflict(message) {
  if (/^操作已派发，未能读取更新后的页面/.test(message))
    return "操作已派发，网页结果尚未确认。请先用 snapshot 核对，勿重复提交";
  if (/截图后视口尺寸已变化|坐标超出当前视口|无法操作此位置/.test(message))
    return "当前坐标不可用，请用 screenshot 重新取图并按新尺寸定位";
  if (/没有找到元素|选择器匹配多个元素|元素不可见|目标被遮挡|元素被遮挡/.test(message))
    return "元素不存在、不唯一或被遮挡。请用 snapshot 核对可见元素，或用 screenshot 查看遮挡";
  if (/请先读取当前页面快照|页面已切换|页面文档已导航或刷新/.test(message))
    return "需要当前页面的快照，请先用 snapshot 或 screenshot 核对页面，勿重复提交";
  return "页面操作失败或状态已变化，请用 snapshot 核对当前页面，勿重复提交";
}
function publicFailure(error) {
  const status = [400, 403, 404, 409, 410, 413, 415, 499].includes(error?.statusCode) ? error.statusCode : error?.code === "ABORT_ERR" ? 499 : 500;
  const messages = { 400: "上下文证据引用或分页无效", 403: "上下文证据不属于当前对话或授权来源", 404: "上下文证据已不可用", 409: "上下文证据版本或归属已变化，不能返回替代结果", 410: "上下文证据工具连接已关闭", 413: "上下文证据请求超过读取预算", 415: "上下文证据请求格式无效", 499: "上下文证据检索已取消", 500: "上下文证据读取失败" };
  return failure(status, messages[status], { 400: "CONTEXT_EVIDENCE_INVALID", 403: "CONTEXT_EVIDENCE_FOREIGN", 404: "CONTEXT_EVIDENCE_NOT_FOUND", 409: "CONTEXT_EVIDENCE_STALE", 410: "CONTEXT_EVIDENCE_CLOSED", 413: "CONTEXT_EVIDENCE_TOO_LARGE", 415: "CONTEXT_EVIDENCE_INVALID", 499: "CONTEXT_EVIDENCE_CANCELLED", 500: "CONTEXT_EVIDENCE_FAILED" }[status]);
}
function parseReference(reference) {
  if (typeof reference !== "string" || !reference.startsWith(PREFIX)) throw publicFailure({ statusCode: 400 });
  const query = reference.slice(PREFIX.length);
  if (!query || query.includes("#") || query.includes("?") || /%(?![a-f0-9]{2})/i.test(query)) throw publicFailure({ statusCode: 400 });
  const params = new URLSearchParams(query), allowed = new Set(["kind", "ownerSessionId", "messageId", "taskId", "toolCallId", "revision"]);
  for (const key of params.keys()) if (!allowed.has(key) || params.getAll(key).length !== 1) throw publicFailure({ statusCode: 400 });
  const kind = params.has("kind") ? params.get("kind") : "tool", ownerSessionId = params.get("ownerSessionId"), messageId = params.get("messageId"), toolCallId = params.get("toolCallId"), revision = params.get("revision");
  if (!["tool", "message"].includes(kind) || !identity(ownerSessionId) || !identity(messageId) || !/^[a-f0-9]{64}$/.test(revision || "")
    || kind === "tool" && !identity(toolCallId) || kind === "message" && params.has("toolCallId") || params.has("taskId") && !identity(params.get("taskId"))) throw publicFailure({ statusCode: 400 });
  return { kind, ownerSessionId, messageId, ...(kind === "tool" ? { toolCallId } : {}), revision, ...(params.has("taskId") ? { taskId: params.get("taskId") } : {}) };
}
function createContextEvidenceHost(options = {}) {
  if (typeof options.getSession !== "function" || typeof options.readEvidence !== "function") throw new TypeError("Context evidence host requires trusted session and evidence readers");
  const getSession = options.getSession, readEvidence = options.readEvidence, resolveAllowedOwner = options.resolveAllowedOwner;
  const entries = new Map(), tokens = new Map();
  let server = null, origin = null, starting = null, stopping = null, hostClosed = false;
  function session(id) { let value; try { value = getSession(id); } catch (_) { throw publicFailure({ statusCode: 404 }); } if (!value || value.id !== id) throw publicFailure({ statusCode: 404 }); return value; }
  function active(entry) { if (hostClosed || entry.closed || entries.get(entry.id) !== entry) throw closed(); return session(entry.id); }
  async function allowedOwner(requester, binding) {
    if (requester.id === binding.ownerSessionId) return requester;
    if (typeof resolveAllowedOwner !== "function") throw publicFailure({ statusCode: 403 });
    const owner = await resolveAllowedOwner(requester, Object.freeze({ ...binding }));
    if (!owner || owner.id !== binding.ownerSessionId || session(owner.id) !== owner) throw publicFailure({ statusCode: 403 });
    return owner;
  }
  async function read(entry, value, signal) {
    try {
      const requester = active(entry), params = validateContextEvidenceParams(value), binding = parseReference(params.reference);
      if (signal?.aborted || entry.abort.signal.aborted) throw cancelled();
      const owner = await allowedOwner(requester, binding);
      active(entry); if (signal?.aborted || entry.abort.signal.aborted) throw cancelled();
      const page = await readEvidence(owner, { ...binding, offset: params.offset, limit: params.limit });
      const currentRequester = active(entry);
      if (signal?.aborted || entry.abort.signal.aborted) throw cancelled();
      if (currentRequester !== requester || await allowedOwner(currentRequester, binding) !== owner) throw publicFailure({ statusCode: 403 });
      if (!page || page.source !== (binding.kind === "message" ? "stored_execution_manifest" : "stored_execution_projection") || page.ownerSessionId !== binding.ownerSessionId || page.messageId !== binding.messageId || page.revision !== binding.revision
        || binding.kind === "tool" && page.toolCallId !== binding.toolCallId || Object.hasOwn(binding, "taskId") && page.taskId !== binding.taskId
        || typeof page.text !== "string" || page.text.length > params.limit || page.offset !== params.offset || !Number.isSafeInteger(page.totalChars) || page.totalChars < 0 || typeof page.sourceTruncated !== "boolean"
        || page.nextOffset !== null && (!Number.isSafeInteger(page.nextOffset) || page.nextOffset !== params.offset + page.text.length || page.nextOffset <= params.offset || page.nextOffset > page.totalChars)
        || page.nextOffset === null && params.offset + page.text.length < page.totalChars) throw publicFailure({ statusCode: 409 });
      if (params.offset > page.totalChars) throw publicFailure({ statusCode: 400 });
      return { source: page.source, kind: binding.kind, ownerSessionId: page.ownerSessionId, messageId: page.messageId, taskId: page.taskId || null,
        ...(binding.kind === "tool" ? { toolCallId: page.toolCallId } : {}), revision: page.revision, text: page.text, offset: page.offset, limit: params.limit, totalChars: page.totalChars,
        nextOffset: page.nextOffset, sourceTruncated: page.sourceTruncated === true, rawResultCompleteness: "unknown", retrieved: true,
        retrieval: { tool: "mh_read_context_evidence", requesterSessionId: requester.id, source: page.source, scope: requester.id === owner.id ? "mh-session-history" : "exact-authorized-team-reference" } };
    } catch (error) { throw publicFailure(error); }
  }
  async function handleBridge(req, res) {
    const send = (status, value) => { if (!res.destroyed) { res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }); res.end(JSON.stringify(value)); } };
    try {
      if (!origin || req.method !== "POST" || req.url !== "/context-evidence" || req.headers.origin || req.headers.host !== new URL(origin).host
        || !["127.0.0.1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress)) throw publicFailure({ statusCode: 403 });
      const token = String(req.headers.authorization || "").replace(/^Bearer /, ""), entry = tokens.get(token);
      if (!entry || entry.token !== token) throw publicFailure({ statusCode: 403 });
      active(entry);
      if (!/^application\/json(?:\s*;|$)/i.test(req.headers["content-type"] || "")) throw publicFailure({ statusCode: 415 });
      req.setEncoding("utf8"); let body = "";
      for await (const part of req) { body += part; if (Buffer.byteLength(body) > (entry.resourceTools ? 65536 : BODY_LIMIT)) throw publicFailure({ statusCode: 413 }); }
      let value; try { value = JSON.parse(body); } catch (_) { throw publicFailure({ statusCode: 400 }); }
      if (value?.op !== "resource" && Buffer.byteLength(body) > BODY_LIMIT) throw publicFailure({ statusCode: 413 });
      active(entry); if (tokens.get(token) !== entry) throw closed();
      if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(key => !["op", "args", "connectionId"].includes(key))
        || !["attach", "detach", "heartbeat", "read", "resource"].includes(value.op) || typeof value.connectionId !== "string" || !/^[a-f0-9-]{36}$/.test(value.connectionId)) throw publicFailure({ statusCode: 400 });
      if (["attach", "detach", "heartbeat"].includes(value.op) && value.args !== undefined && (!value.args || typeof value.args !== "object" || Array.isArray(value.args) || Object.keys(value.args).length)) throw publicFailure({ statusCode: 400 });
      const connection = entry.connections.get(value.connectionId);
      if (value.op === "attach") {
        const now = Date.now();
        // A sibling can start after a long model turn or OS sleep. Lack of recent
        // traffic alone is not a disconnect; only reclaim one slot under pressure.
        if (!connection && entry.connections.size >= MAX_CONNECTIONS) {
          let oldest;
          for (const [id, candidate] of entry.connections) {
            if (idle(candidate, now) && (!oldest || candidate.at < oldest.at)) oldest = { id, at: candidate.at };
          }
          if (!oldest) return send(409, { error: "当前会话的工具连接已满", code: "CONTEXT_EVIDENCE_BUSY" });
          entry.connections.delete(oldest.id);
        }
        const attached = connection || {
          askUser: entry.resourceTools?.supportsAskUser?.() === true,
          crossSession: entry.resourceTools?.supportsCrossSession?.() === true,
          calls: new Set(),
          reads: 0,
        };
        attached.at = now;
        entry.connections.set(value.connectionId, attached);
        return send(200, { result: { attached: true, heartbeat: true, ...(entry.resourceTools ? { resources: true } : {}), ...(attached.askUser ? { askUser: true } : {}), ...(attached.crossSession ? { crossSession: true } : {}) } });
      }
      if (value.op === "detach") {
        for (const call of connection?.calls || []) call.abort();
        entry.connections.delete(value.connectionId);
        return send(200, { result: { attached: false } });
      }
      if (!connection) throw closed();
      connection.at = Date.now();
      if (value.op === "heartbeat") return send(200, { result: { attached: true } });
      if (value.op === "resource") {
        if (!entry.resourceTools || !value.args || Object.keys(value.args).some(key => !["name", "arguments"].includes(key))) throw publicFailure({ statusCode: 400 });
        if (value.args.name === ASK_USER.name && !connection.askUser) throw publicFailure({ statusCode: 403 });
        if (isCrossSessionTool(value.args.name) && !connection.crossSession) throw publicFailure({ statusCode: 403 });
        const disconnect = new AbortController(), abort = () => disconnect.abort();
        const calls = connection.calls;
        if (calls.size >= 8) throw publicFailure({ statusCode: 409 });
        calls.add(disconnect);
        res.once("close", abort);
        try {
          const result = await entry.resourceTools.call(value.args.name, value.args.arguments, AbortSignal.any([entry.abort.signal, disconnect.signal]));
          active(entry);
          if (entry.connections.get(value.connectionId) !== connection) throw closed();
          return send(200, { result });
        } catch (error) {
          const messages = value.args.name === ASK_USER.name
            ? { 400: "问题或选项格式无效", 409: "当前提问已失效或已有待回答的问题，请勿推断用户选择", 499: "提问已取消，请勿推断用户选择", 500: "未能收到用户回答" }
            : isCrossSessionTool(value.args.name)
            ? { 400: "跨会话协同参数或目标 ID 无效", 403: "无权访问跨会话协同工具", 404: "目标会话或团队不存在或已删除", 409: "当前任务状态已变化，请重试", 499: "跨会话读取已取消", 501: "当前工作台未启用跨会话协同服务", 503: "目标会话历史暂时无法读取" }
            : value.args.name === "mh_browse"
            ? { 400: "浏览器参数无效，请使用 HTTP(S) 地址或页面快照中的选择器", 403: "本轮浏览器使用未获允许，请勿自动重试",
                404: "对话或浏览器不可用", 409: browserConflict(error.message),
                413: value.args.arguments?.op === "screenshot" ? "截图过大，请缩小浏览器视口" : "浏览器输入过长", 499: "浏览器操作已取消", 500: "浏览器操作未确认，请核对右栏页面" }
            : { 400: "资源名称、格式或参数无效", 403: "资源操作超出当前权限或未获批准", 404: "当前资源或项目不存在", 409: "资源重名、会话或资源状态已变化", 413: "资源超出大小限制", 499: "资源工具请求已取消" };
          const status = Object.hasOwn(messages, error.statusCode) ? error.statusCode : 500;
          return send(status, { error: messages[status] || "彗心资源操作失败", code: "MH_RESOURCE_ERROR" });
        } finally { res.removeListener("close", abort); calls.delete(disconnect); connection.at = Date.now(); }
      }
      connection.reads++;
      try {
        const result = await read(entry, value.args, entry.abort.signal);
        active(entry); if (entry.connections.get(value.connectionId) !== connection) throw closed();
        send(200, { result });
      } finally { connection.reads--; connection.at = Date.now(); }
    } catch (error) { const safe = publicFailure(error); send(safe.statusCode, { error: safe.message, code: safe.code }); }
  }
  async function bridge() {
    if (hostClosed) throw closed(); if (origin) return origin; if (starting) return starting;
    starting = new Promise((resolve, reject) => {
      server = http.createServer((req, res) => { handleBridge(req, res); });
      server.requestTimeout = 10000; server.headersTimeout = 10000; server.keepAliveTimeout = 1000;
      server.once("error", reject); server.listen(0, "127.0.0.1", () => { origin = "http://127.0.0.1:" + server.address().port; resolve(origin); });
    }).finally(() => { starting = null; });
    return starting;
  }
  function forSession(id) {
    if (!identity(id)) throw publicFailure({ statusCode: 400 }); session(id); if (hostClosed) throw closed();
    let entry = entries.get(id);
    if (!entry || entry.closed) { entry = { id, token: crypto.randomBytes(32).toString("hex"), closed: false, connections: new Map(), abort: new AbortController(),
      resourceTools: options.resourceToolsForSession?.(session(id)) }; entries.set(id, entry); tokens.set(entry.token, entry); }
    return Object.freeze({ read: (params, signal) => read(entry, params, signal),
      resourceTools: entry.resourceTools && { call: (name, args, signal) => {
        active(entry);
        return entry.resourceTools.call(name, args, AbortSignal.any([entry.abort.signal, signal].filter(Boolean)));
      } },
      connectionStatus() {
        try { active(entry); } catch (_) { return { attached: false }; }
        const now = Date.now(), live = [...entry.connections.values()].filter(c => !idle(c, now));
        return { attached: live.length > 0, ...(live.some(c => c.askUser) ? { askUser: true } : {}) };
      },
      async integration() {
        active(entry); const address = await bridge(); active(entry);
        const env = { MH_CONTEXT_EVIDENCE_BRIDGE_URL: address + "/context-evidence", MH_CONTEXT_EVIDENCE_BRIDGE_TOKEN: entry.token }, command = process.execPath, args = [path.join(__dirname, "context-evidence-mcp.js")];
        return { codex: { command, args, env, ...(entry.resourceTools?.supportsAskUser?.() ? { tool_timeout_sec: 300 } : {}) }, acp: { name: "mh_context_evidence", command, args, env: Object.entries(env).map(([name, value]) => ({ name, value })) } };
      }, close: () => entries.get(id) === entry ? closeSession(id) : Promise.resolve({ closed: true, alreadyRevoked: true }) });
  }
  async function closeSession(id) {
    const entry = entries.get(id); if (!entry) return { closed: true };
    entry.closed = true; tokens.delete(entry.token); entry.token = null; entry.connections.clear(); entry.abort.abort(); entries.delete(id);
    return { closed: true };
  }
  function close() {
    if (stopping) return stopping; hostClosed = true;
    stopping = Promise.resolve().then(async () => { for (const id of [...entries.keys()]) await closeSession(id); if (starting) await starting; tokens.clear(); if (server?.listening) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); } origin = null; });
    return stopping;
  }
  return Object.freeze({ forSession, closeSession, close });
}
module.exports = { createContextEvidenceHost, parseReference };
