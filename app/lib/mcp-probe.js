"use strict";

// A deliberately short-lived MCP client. Never invoke a tool, follow a
// redirect, answer server requests, or publish server-supplied free text.
const dns = require("node:dns/promises");
const https = require("node:https");
const path = require("node:path");
const { pinnedAddress } = require("./web-tools-host");
const { resolveMcp } = require("./integration-runtime");
const { withStdio } = require("./mcp-probe-stdio");
const { redactString } = require("../../probes/lib/redact");

const VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"];
const object = v => !!v && typeof v === "object" && !Array.isArray(v);
const fault = (statusCode, message) => Object.assign(new Error(message), { statusCode });
const invalid = () => fault(502, "MCP 返回的握手或工具清单格式无效");
const tooLarge = () => fault(502, "MCP 响应或工具清单超过探测上限");
const failed = () => fault(502, "无法连接 MCP，请核对端点、证书与网络");
const cancelled = () => fault(504, "探测已超时或取消，请核对配置");
function result(response, id) {
  if (response?.jsonrpc !== "2.0" || response.id !== id || "method" in response) throw invalid();
  if ("error" in response) throw fault(502, "MCP 拒绝了初始化或工具清单请求");
  if (!object(response.result)) throw invalid();
  return response.result;
}

async function discover(exchange, secrets) {
  let id = 1;
  const hello = result(await exchange({ jsonrpc: "2.0", id, method: "initialize",
    params: { protocolVersion: VERSIONS[0], clientInfo: { name: "Huixin", version: "0.5.0" }, capabilities: {} } }), id);
  const version = hello.protocolVersion;
  if (!VERSIONS.includes(version) || !object(hello.capabilities) || !object(hello.serverInfo) ||
      typeof hello.serverInfo.name !== "string" || typeof hello.serverInfo.version !== "string") throw invalid();
  await exchange({ jsonrpc: "2.0", method: "notifications/initialized" }, version);
  if (!("tools" in hello.capabilities)) return { version, supportsTools: false, tools: [] };
  if (!object(hello.capabilities.tools)) throw invalid();
  const names = new Set(), cursors = new Set();
  let cursor;
  for (let page = 0; page < 8; page++) {
    id++;
    const data = result(await exchange({ jsonrpc: "2.0", id, method: "tools/list", params: cursor ? { cursor } : {} }, version), id);
    if (!Array.isArray(data.tools)) throw invalid();
    if (data.tools.length + names.size > 512) throw tooLarge();
    for (const tool of data.tools) {
      const name = tool?.name;
      if (typeof name !== "string" || !/^[\w.-]{1,128}$/.test(name) || names.has(name) ||
          !object(tool.inputSchema) || tool.inputSchema.type !== "object" || redactString(name) !== name ||
          /^(?:gh[pousr]_|github_pat_|xox[baprs]-|ya29\.)/i.test(name) ||
          secrets.some(secret => secret.length < 6 ? name === secret : name.includes(secret))) throw invalid();
      names.add(name);
    }
    cursor = data.nextCursor;
    if (cursor == null) return { version, supportsTools: true, tools: [...names] };
    if (typeof cursor !== "string" || !cursor || cursor.length > 4096 || cursors.has(cursor)) throw invalid();
    cursors.add(cursor);
  }
  throw tooLarge();
}

async function readResponse(res, message, budget) {
  if ([401, 403].includes(res.statusCode)) throw fault(502, "MCP 认证失败，请核对授权和请求头引用");
  if (message.id === undefined) {
    if (res.statusCode !== 202) throw invalid();
    return;
  }
  if (res.statusCode !== 200) throw fault(502, "MCP 端点拒绝请求或返回重定向");
  const type = String(res.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
  if (!["application/json", "text/event-stream"].includes(type)) throw invalid();
  if (Number(res.headers["content-length"]) > budget.remaining) throw tooLarge();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let pending = "", scanned = 0;
  for await (const chunk of res) {
    budget.remaining -= chunk.length;
    if (budget.remaining < 0) throw tooLarge();
    pending += decoder.decode(chunk, { stream: true });
    if (type !== "text/event-stream") continue;
    // An SSE POST can stay open after the matching response. Stop at that
    // frame, ignoring notifications and heartbeats, never a reverse request.
    const separator = /\r?\n\r?\n/g;
    separator.lastIndex = Math.max(0, scanned - 3);
    let boundary, start = 0;
    while ((boundary = separator.exec(pending))) {
      const frame = pending.slice(start, boundary.index);
      if (frame.length > 1024 * 1024) throw tooLarge();
      start = separator.lastIndex;
      const data = frame.split(/\r?\n/).filter(l => l.startsWith("data:")).map(l => l.slice(5).trimStart()).join("\n");
      if (!data) continue;
      const rpc = JSON.parse(data);
      if (rpc?.jsonrpc === "2.0" && typeof rpc.method === "string" && !("id" in rpc)) continue;
      return rpc;
    }
    pending = pending.slice(start);
    scanned = pending.length;
    if (scanned > 1024 * 1024) throw tooLarge();
  }
  if (type !== "application/json" || !res.complete) throw invalid();
  return JSON.parse(pending + decoder.decode());
}

async function withHttp(config, signal, run) {
  const url = new URL(config.url);
  if (url.protocol !== "https:" || url.port || url.username || url.password || url.search || url.hash) {
    throw fault(400, "远程探测仅支持使用默认端口的公网 HTTPS 地址");
  }
  let address;
  try { address = await pinnedAddress(url, dns.lookup, false, signal); }
  catch (error) {
    if (signal.aborted) throw cancelled();
    if (error.code === "WEB_PRIVATE_ADDRESS_FORBIDDEN") throw fault(400, "远程探测不允许访问本机或内网地址");
    throw failed();
  }
  const budget = { remaining: 2 * 1024 * 1024 };
  let session;
  return run(async (message, version) => {
    if (signal.aborted) throw cancelled();
    const headers = { ...config.http_headers, "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
    if (version) headers["MCP-Protocol-Version"] = version;
    if (session) headers["MCP-Session-Id"] = session;
    let response;
    try {
      response = await new Promise((resolve, reject) => {
        const req = https.request(url, { method: "POST", signal, agent: false, rejectUnauthorized: true,
          headers, family: address.family, lookup(_host, options, done) {
            done(null, options.all ? [address] : address.address, options.all ? undefined : address.family);
          } }, resolve);
        req.on("error", reject);
        req.end(JSON.stringify(message));
      });
      const rpc = await readResponse(response, message, budget);
      if (!version && response.headers["mcp-session-id"] !== undefined) {
        session = response.headers["mcp-session-id"];
        if (typeof session !== "string" || !/^[\x21-\x7e]{1,2048}$/.test(session)) throw invalid();
      }
      return rpc;
    } catch (error) {
      if (signal.aborted) throw cancelled();
      if (error instanceof SyntaxError) throw invalid();
      if (error.statusCode === 502) throw error;
      throw failed();
    } finally { response?.destroy(); }
  });
}

async function probeMcp(row, env, signal) {
  const start = Date.now();
  if (signal.aborted) throw cancelled();
  if (row.transport === "sse") throw fault(400, "旧式 SSE 仅支持在原生会话中诊断");
  if (row.transport === "stdio" && (!path.isAbsolute(row.command || "") || /^[\\/]{2}/.test(row.command))) {
    throw fault(400, "请先配置已安装的本机可执行文件绝对路径，探测不会安装软件包");
  }
  const config = resolveMcp(row, env).codex;
  const secrets = Object.values(config.env || config.http_headers || {}).flatMap(s => [s, s.replace(/^(?:Bearer|Basic)\s+/i, "")]).filter(Boolean);
  const transport = row.transport === "stdio" ? withStdio : withHttp;
  const capabilities = await transport(config, signal, exchange => discover(exchange, secrets));
  if (signal.aborted) throw cancelled();
  return { id: row.id, revision: row.revision, transport: row.transport, elapsedMs: Date.now() - start, ...capabilities };
}

module.exports = { probeMcp };
