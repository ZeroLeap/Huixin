"use strict";

// Claude Code is not an ACP server. This bridge uses Anthropic's documented
// bidirectional Agent SDK stream-json transport, without installing an SDK.
// Protocol reference: anthropics/claude-agent-sdk-python/_internal/query.py.
const { spawn } = require("child_process");
const { randomUUID } = require("crypto");
const readline = require("readline");
const path = require("path");
const os = require("os");
const fs = require("fs");

const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_IMAGE_TOTAL = 12 * 1024 * 1024;
const IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp"]);

// ACP carries image data beside mimeType; native Claude stream-json uses the
// Anthropic base64 source object. Validate the entire turn before writing any
// content, and project only supported fields rather than forwarding native input.
function nativePrompt(blocks) {
  const invalid = message => new Error(`Claude 图片或上下文${message}`);
  if (!Array.isArray(blocks) || !blocks.length) throw invalid("内容无效");
  let count = 0, total = 0;
  return Array.from(blocks, block => {
    if (block && block.type === "text" && typeof block.text === "string") return { type: "text", text: block.text };
    if (!block || block.type !== "image") throw invalid("包含不支持的内容块");
    if (++count > 8) throw invalid("一次最多支持 8 个图片附件");
    const { data, mimeType } = block;
    if (!IMAGE_MIMES.has(mimeType) || typeof data !== "string" || !data.length
      || data.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4 || data.length % 4 !== 0
      || !/^[A-Za-z0-9+/]*={0,2}$/.test(data)) throw invalid("格式无效");
    const bytes = Buffer.from(data, "base64");
    total += bytes.length;
    if (!bytes.length || bytes.length > MAX_IMAGE_BYTES || total > MAX_IMAGE_TOTAL) throw invalid("附件超出大小限制");
    if (bytes.toString("base64") !== data) throw invalid("格式必须是标准 base64");
    const actualMime = bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ? "image/png"
      : bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255 ? "image/jpeg"
        : bytes.length >= 12 && bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP" ? "image/webp" : null;
    if (actualMime !== mimeType) throw invalid("内容与声明格式不一致");
    return { type: "image", source: { type: "base64", media_type: mimeType, data } };
  });
}

function nativeCommand(explicit) {
  const candidate = explicit || process.env.CLAUDE_BIN;
  if (candidate) {
    if (/\.(cmd|bat|ps1)$/i.test(candidate)) throw new Error("Claude 桥接需要原生可执行文件，不能使用 shell shim");
    return candidate;
  }
  if (process.platform !== "win32") return "claude";
  const home = os.homedir();
  for (const p of [path.join(home, ".local/bin/claude.exe"), path.join(home, "AppData/Roaming/npm/node_modules/@anthropic-ai/claude-code/bin/claude.exe"), path.join(home, "AppData/Local/claude/claude.exe")]) {
    if (fs.existsSync(p)) return p;
  }
  throw new Error("未找到原生 claude.exe，请安装 Claude Code 后重新检测");
}

function mcpConfig(servers = []) {
  const out = {};
  for (const s of servers) {
    if (!s || !s.name || Object.hasOwn(out, s.name) || ["__proto__", "constructor", "prototype"].includes(s.name)) throw new Error("MCP 服务器名称无效或重复");
    if (s.type === "http" || s.type === "sse") {
      const headers = Object.fromEntries((s.headers || []).map(x => [x.name, x.value]));
      out[s.name] = { type: s.type, url: s.url, headers };
    } else if ((!s.type || s.type === "stdio") && typeof s.command === "string") {
      out[s.name] = { command: s.command, args: s.args || [], env: Object.fromEntries((s.env || []).map(x => [x.name, x.value])) };
    } else throw new Error("Claude 不支持此 MCP 传输配置");
  }
  return { mcpServers: out };
}

function extractClaudeToolResultText(content) {
  if (typeof content === "string") return content.slice(0, 8000);
  if (!Array.isArray(content)) return null;
  const parts = content
    .filter(b => b && b.type === "text" && typeof b.text === "string")
    .map(b => b.text);
  return parts.length ? parts.join("\n").slice(0, 8000) : null;
}

function extractClaudeResultMeta(event) {
  if (!event || typeof event !== "object") return null;
  const out = {};
  const raw = event.usage && typeof event.usage === "object" && !Array.isArray(event.usage) ? event.usage : null;
  if (raw) {
    const u = {};
    let any = false;
    for (const key of ["input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"]) {
      if (Number.isSafeInteger(raw[key]) && raw[key] >= 0) {
        u[key] = raw[key];
        any = true;
      }
    }
    if (any) {
      u.inputIncludesCached = false;
      if (Number.isSafeInteger(u.input_tokens) && Number.isSafeInteger(u.output_tokens)) {
        const total = u.input_tokens + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0) + u.output_tokens;
        if (Number.isSafeInteger(total)) u.total_tokens = total;
      }
      out.usage = u;
    }
  }
  const cost = typeof event.total_cost_usd === "number" && Number.isFinite(event.total_cost_usd) && event.total_cost_usd >= 0
    ? event.total_cost_usd
    : typeof event.cost_usd === "number" && Number.isFinite(event.cost_usd) && event.cost_usd >= 0
      ? event.cost_usd
      : null;
  if (cost !== null) {
    out.total_cost_usd = cost;
    if (out.usage) out.usage.costUsd = cost;
  }
  return Object.keys(out).length ? out : null;
}

function normalizeAskUserQuestions(rawQuestions) {
  if (!Array.isArray(rawQuestions)) return [];
  const out = [];
  const usedIds = new Set();
  for (let i = 0; i < Math.min(rawQuestions.length, 20); i++) {
    const q = rawQuestions[i];
    if (!q || typeof q !== "object" || Array.isArray(q)) continue;
    const question = typeof q.question === "string" ? q.question.trim().slice(0, 16000) : "";
    if (!question) continue;
    let id = typeof q.id === "string" && q.id.trim() ? q.id.trim().slice(0, 200) : `q_${i + 1}`;
    while (usedIds.has(id)) id = `${id}_${i + 1}`;
    usedIds.add(id);
    const seenLabels = new Set();
    const options = Array.isArray(q.options)
      ? q.options.slice(0, 50).flatMap((o) => {
        const label = typeof o === "string" ? o.trim() : (o && typeof o.label === "string" ? o.label.trim() : "");
        if (!label || seenLabels.has(label)) return [];
        seenLabels.add(label);
        const description = typeof o === "object" && o && typeof o.description === "string" ? o.description.slice(0, 4000) : "";
        return [{ label: label.slice(0, 1000), description }];
      })
      : [];
    out.push({
      id,
      header: typeof q.header === "string" ? q.header.slice(0, 200) : "",
      question,
      multiSelect: q.multiSelect === true || q.is_multi_select === true,
      isOther: q.isOther !== false,
      isSecret: q.isSecret === true,
      options,
    });
  }
  return out;
}

class ClaudeSession {
  constructor(options = {}) {
    this.id = options.id || randomUUID();
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(this.id)) throw new Error("Claude 会话 ID 必须是明确的 UUID");
    this.options = options;
    this.spawn = options.spawn || spawn;
    this.notify = options.notify || (() => {});
    this.ask = options.ask || (() => Promise.reject(new Error("Permission handler unavailable")));
    this.askUserInput = typeof options.askUserInput === "function" ? options.askUserInput : null;
    this.pending = new Map();
    this.permissions = new Map();
    this.seq = 0;
    this.child = null;
    this.dead = false;
    this.turn = null;
    this.model = options.model || null;
    this.models = [];
  }
  write(message) {
    if (this.dead || !this.child || !this.child.stdin.writable) throw new Error("Claude 连接已关闭");
    this.child.stdin.write(JSON.stringify(message) + "\n");
  }
  async start() {
    const args = ["--print", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--include-partial-messages", "--permission-prompt-tool", "stdio", "--permission-mode", "default", "--strict-mcp-config", "--mcp-config", JSON.stringify(mcpConfig(this.options.mcpServers))];
    args.push(this.options.resume ? `--resume=${this.id}` : `--session-id=${this.id}`);
    if (this.options.executionMode === "read-only") args.push("--tools", "Read,Glob,Grep,WebFetch,WebSearch");
    if (this.model) args.push("--model", this.model);
    this.child = this.spawn(nativeCommand(this.options.command), args, { cwd: this.options.cwd || process.cwd(), env: process.env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    this.child.on("error", e => this.abort(new Error(`Claude 进程启动失败 (${e.code || "error"})`)));
    this.child.on("exit", (code, signal) => this.abort(new Error(`Claude 连接断开 (exit=${code}, signal=${signal || "none"})`)));
    this.child.stdin.on("error", () => this.abort(new Error("Claude 输入通道已关闭")));
    // Never forward stderr as assistant content, or expose authentication/config.
    this.child.stderr.on("data", () => {});
    this.lines = readline.createInterface({ input: this.child.stdout });
    this.lines.on("line", line => {
      if (!line.trim() || !line.trim().startsWith("{")) return;
      try { this.receive(JSON.parse(line)); } catch (_) { this.abort(new Error("Claude stream-json 协议数据无效")); }
    });
    this.lines.on("close", () => { if (!this.dead) this.abort(new Error("Claude 输出通道已关闭")); });
    try {
      const init = await this.control({ subtype: "initialize", hooks: null }, this.options.initTimeout || 30000);
      this.models = (init.models || []).filter(x => x && typeof x.value === "string").map(x => ({ modelId: x.value, name: x.displayName || x.value, description: x.description || "" }));
      return init;
    } catch (e) { this.close(); throw e; }
  }
  control(request, timeout = 15000) {
    const id = `mh_${++this.seq}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error("Claude 控制请求超时")); }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      try { this.write({ type: "control_request", request_id: id, request }); }
      catch (e) { clearTimeout(timer); this.pending.delete(id); reject(e); }
    });
  }
  async readMcpStatus() {
    if (!this.child || this.dead) throw new Error("Claude 连接尚未就绪");
    const result = await this.control({ subtype: "mcp_status" }, 5000);
    if (!Array.isArray(result?.mcpServers)) throw new Error("Claude MCP 目录响应无效");
    // Claude also returns launch configuration, auth errors and tool descriptions.
    // Only the identifiers and status needed by the bound native catalog cross ACP.
    const safeName = name => typeof name === "string" && /^[A-Za-z0-9_.:-]{1,120}$/.test(name);
    const servers = [];
    for (const server of result.mcpServers) {
      if (!safeName(server?.name)) continue;
      const status = ["connected", "failed", "needs-auth", "pending", "disabled"].includes(server.status)
        ? server.status : "unknown";
      const row = { name: server.name, status };
      if (status === "connected" && Array.isArray(server.tools) && server.tools.every(tool => safeName(tool?.name))) {
        row.tools = server.tools.map(tool => ({ name: tool.name }));
      }
      servers.push(row);
    }
    return { servers };
  }
  update(update) { this.notify({ method: "session/update", params: { sessionId: this.id, update } }); }
  receive(event) {
    if (this.dead) return;
    if (event.type === "control_response") {
      const r = event.response || {}, p = this.pending.get(r.request_id);
      if (!p) return;
      if (event.session_id && event.session_id !== this.id) { this.abort(new Error("Claude 返回了不同会话的控制响应")); return; }
      clearTimeout(p.timer); this.pending.delete(r.request_id);
      if (r.subtype === "success") p.resolve(r.response || {});
      else p.reject(new Error("Claude 不支持或拒绝此控制请求"));
      return;
    }
    if (event.type === "control_request") { void this.permission(event); return; }
    if (event.type === "control_cancel_request") { this.permissions.delete(event.request_id); return; }
    if (event.session_id && event.session_id !== this.id) { this.abort(new Error("Claude 返回了不同会话的事件")); return; }
    if (event.parent_tool_use_id) return; // Native child text must not pollute parent output.
    if (!this.turn) return;
    if (event.type === "stream_event") {
      const d = event.event && event.event.delta;
      if (d && d.type === "text_delta" && typeof d.text === "string") {
        this.turn.streamed = true;
        this.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: d.text } });
      }
    } else if (event.type === "assistant") {
      if (event.message && event.message.model) this.model = event.message.model;
      const msgUsage = event.message && event.message.usage;
      if (msgUsage && typeof msgUsage === "object") {
        const used = (Number.isSafeInteger(msgUsage.input_tokens) ? msgUsage.input_tokens : 0)
          + (Number.isSafeInteger(msgUsage.cache_read_input_tokens) ? msgUsage.cache_read_input_tokens : 0)
          + (Number.isSafeInteger(msgUsage.cache_creation_input_tokens) ? msgUsage.cache_creation_input_tokens : 0);
        if (Number.isSafeInteger(used) && used > 0) {
          this.turn.lastPromptTokens = used;
          this.update({ sessionUpdate: "usage_update", used });
        }
      }
      for (const c of (event.message && event.message.content) || []) {
        if (c.type === "text" && !this.turn.streamed) this.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: c.text } });
        if (c.type === "tool_use") {
          const isSubagent = (c.name === "Task" || c.name === "Agent")
            && c.input && typeof c.input === "object" && !Array.isArray(c.input)
            && (typeof c.input.prompt === "string" || typeof c.input.description === "string" || typeof c.input.subagent_type === "string");
          let subMeta = null;
          if (isSubagent && typeof c.id === "string" && c.id) {
            subMeta = {
              toolCallId: c.id,
              tool: c.name,
              subagentType: typeof c.input.subagent_type === "string" ? c.input.subagent_type.slice(0, 120) : null,
              description: typeof c.input.description === "string" ? c.input.description.slice(0, 240) : null,
              prompt: typeof c.input.prompt === "string" ? c.input.prompt.slice(0, 4000) : null,
              model: typeof c.input.model === "string" ? c.input.model.slice(0, 120) : null,
              status: "running",
            };
            this.turn.subagents.set(c.id, subMeta);
          }
          this.update({
            sessionUpdate: "tool_call",
            toolCallId: c.id,
            title: c.name,
            kind: "other",
            status: "in_progress",
            rawInput: c.input,
            ...(subMeta ? { _meta: { claudeSubagent: subMeta } } : {}),
          });
        }
      }
      this.turn.streamed = false;
    } else if (event.type === "user") {
      for (const c of (event.message && event.message.content) || []) if (c.type === "tool_result") {
        const sub = this.turn.subagents && this.turn.subagents.get(c.tool_use_id);
        const status = c.is_error ? "failed" : "completed";
        const message = sub ? extractClaudeToolResultText(c.content) : null;
        this.update({
          sessionUpdate: "tool_call_update",
          toolCallId: c.tool_use_id,
          status,
          ...(sub ? { _meta: { claudeSubagent: { ...sub, status, ...(message != null ? { message } : {}) } } } : {}),
        });
      }
    } else if (event.type === "result") {
      if (event.is_error || event.subtype !== "success") this.settle(new Error(`Claude 原生执行失败 (${String(event.subtype || "unknown").replace(/[^a-z_]/gi, "")})`));
      else {
        const modelUsage = event.modelUsage && typeof event.modelUsage === "object" && !Array.isArray(event.modelUsage) ? event.modelUsage : null;
        let contextWindow = null;
        if (modelUsage) {
          const exact = this.model && modelUsage[this.model];
          const entries = Object.values(modelUsage);
          const picked = exact || (entries.length === 1 ? entries[0] : null);
          if (picked && Number.isSafeInteger(picked.contextWindow) && picked.contextWindow > 0) contextWindow = picked.contextWindow;
        }
        const used = Number.isSafeInteger(this.turn.lastPromptTokens) && this.turn.lastPromptTokens > 0 ? this.turn.lastPromptTokens : null;
        if (used !== null || contextWindow !== null) {
          this.update({ sessionUpdate: "usage_update", ...(used !== null ? { used } : {}), ...(contextWindow !== null ? { size: contextWindow } : {}) });
        }
        this.settle(null, "end_turn", extractClaudeResultMeta(event));
      }
    }
  }
  async permission(event) {
    const r = event.request || {}, id = event.request_id;
    if (typeof id !== "string") return;
    if (r.subtype !== "can_use_tool" || !this.turn) {
      this.write({ type: "control_response", response: { subtype: "error", request_id: id, error: "此交互类型尚未接入，请在原生 CLI 中处理" } });
      return;
    }
    if (r.tool_name === "AskUserQuestion" && r.input && Array.isArray(r.input.questions) && typeof this.askUserInput === "function") {
      const questions = normalizeAskUserQuestions(r.input.questions);
      if (questions.length) {
        const token = {};
        this.permissions.set(id, token);
        let result = null;
        try {
          result = await this.askUserInput({ sessionId: this.id, itemId: r.tool_use_id || id, questions });
        } catch (_) {}
        if (this.dead || this.permissions.get(id) !== token) return;
        this.permissions.delete(id);
        const claudeAnswers = {};
        const rawAnswers = result && result.answers && typeof result.answers === "object" ? result.answers : {};
        for (const q of questions) {
          const entry = rawAnswers[q.id];
          const vals = entry && Array.isArray(entry.answers) ? entry.answers.filter((v) => typeof v === "string" && v.trim()) : [];
          if (vals.length) claudeAnswers[q.question] = vals.join(", ");
        }
        const ok = Object.keys(claudeAnswers).length > 0;
        try {
          this.write({
            type: "control_response",
            response: {
              subtype: "success",
              request_id: id,
              response: ok
                ? { behavior: "allow", updatedInput: { ...(r.input || {}), answers: claudeAnswers } }
                : { behavior: "deny", message: "用户未回答或取消了提问" },
            },
          });
        } catch (_) { this.abort(new Error("Claude 问答响应发送失败，连接已关闭")); }
        return;
      }
    }
    const token = {};
    this.permissions.set(id, token);
    let allow = false;
    try {
      const answer = await this.ask({ sessionId: this.id, toolCall: { toolCallId: r.tool_use_id || id, title: r.tool_name || "Claude tool", kind: "other", status: "pending", rawInput: r.input }, options: [{ optionId: "allow_once", name: "允许一次", kind: "allow_once" }, { optionId: "reject_once", name: "拒绝", kind: "reject_once" }] });
      allow = answer && answer.outcome && answer.outcome.outcome === "selected" && answer.outcome.optionId === "allow_once";
    } catch (_) { /* No UI decision is a denial, never automatic permission. */ }
    if (this.dead || this.permissions.get(id) !== token) return;
    this.permissions.delete(id);
    try {
      this.write({ type: "control_response", response: { subtype: "success", request_id: id, response: allow ? { behavior: "allow", updatedInput: r.input || {} } : { behavior: "deny", message: "用户拒绝或权限请求已取消" } } });
    } catch (_) { this.abort(new Error("Claude 权限响应发送失败，连接已关闭")); }
  }
  prompt(blocks) {
    if (this.dead) return Promise.reject(new Error("Claude 会话已断开，请恢复会话"));
    if (this.turn) return Promise.reject(new Error("Claude 会话仍在执行"));
    let content;
    try { content = nativePrompt(blocks); } catch (error) { return Promise.reject(error); }
    return new Promise((resolve, reject) => {
      this.turn = { resolve, reject, streamed: false, subagents: new Map() };
      this.timer = setTimeout(() => this.abort(new Error("Claude 执行超时，请恢复会话后重试")), this.options.turnTimeout || 600000);
      try { this.write({ type: "user", session_id: this.id, parent_tool_use_id: null, message: { role: "user", content } }); }
      catch (e) { this.settle(e); }
    });
  }
  settle(error, stopReason, extra) {
    clearTimeout(this.timer);
    const t = this.turn; this.turn = null;
    this.permissions.clear();
    if (!t) return;
    if (error) t.reject(error); else t.resolve({ stopReason, ...(extra || {}) });
  }
  async cancel() {
    if (!this.turn) return;
    try { await this.control({ subtype: "interrupt" }, 2000); } catch (_) { this.close(); }
    this.settle(null, "cancelled");
    // Terminate to prevent a late result from being mistaken for a new turn.
    this.close();
  }
  abort(error) {
    if (this.dead) return;
    this.dead = true; this.settle(error);
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(error); }
    this.pending.clear(); this.permissions.clear();
    if (this.child) this.child.kill();
  }
  close() { this.abort(new Error("Claude 会话已关闭")); }
  state() { return { sessionId: this.id, models: { availableModels: this.models, currentModelId: this.model } }; }
}

function runStdio(options = {}) {
  const sessions = new Map(), waiting = new Map(); let seq = 0;
  const send = msg => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
  const ask = params => new Promise((resolve, reject) => { const id = `permission_${++seq}`; waiting.set(id, { resolve, reject, sessionId: params.sessionId }); send({ id, method: "session/request_permission", params }); });
  const askUserInput = params => new Promise((resolve, reject) => { const id = `user_input_${++seq}`; waiting.set(id, { resolve, reject, sessionId: params.sessionId }); send({ id, method: "mh/request_user_input", params }); });
  const cancelWaiters = sid => { for (const [id, p] of waiting) if (!sid || p.sessionId === sid) { waiting.delete(id); p.reject(new Error("Request expired")); } };
  const handle = async m => {
    if (!m.method && waiting.has(m.id)) { const p = waiting.get(m.id); waiting.delete(m.id); m.error ? p.reject(new Error("Permission rejected")) : p.resolve(m.result); return; }
    const p = m.params || {}; let result;
    try {
      if (m.method === "initialize") result = { protocolVersion: 1, agentInfo: { name: "claude-native-bridge", version: "1" }, agentCapabilities: { loadSession: true, promptCapabilities: { image: true, embeddedContext: false }, mcpCapabilities: { http: true, sse: true }, _meta: { mh: { sessionMcpStatus: true } } }, authMethods: [] };
      else if (m.method === "session/new" || m.method === "session/load") {
        if (m.method === "session/load" && sessions.has(p.sessionId) && !sessions.get(p.sessionId).dead) {
          const existing = sessions.get(p.sessionId);
          if (JSON.stringify(mcpConfig(existing.options.mcpServers)) !== JSON.stringify(mcpConfig(p.mcpServers || []))) throw new Error("此 Claude 会话的 MCP 配置已变化，请重建连接后恢复会话");
          result = existing.state();
        }
        else {
          const s = new ClaudeSession({ ...options, id: m.method === "session/load" ? p.sessionId : undefined, resume: m.method === "session/load", cwd: p.cwd, mcpServers: p.mcpServers || [], model: p.model || (p._meta && p._meta.model), notify: send, ask, askUserInput });
          await s.start(); sessions.set(s.id, s); result = s.state();
        }
      } else {
        const s = sessions.get(p.sessionId); if (!s) throw new Error("未知 Claude 会话");
        if (m.method === "session/prompt") { try { result = await s.prompt(p.prompt); } finally { cancelWaiters(s.id); } }
        else if (m.method === "session/cancel") { cancelWaiters(s.id); await s.cancel(); result = {}; }
        else if (m.method === "_mh/session/mcp_status") result = await s.readMcpStatus();
        else if (m.method === "session/set_model") { if (s.turn) throw new Error("执行期间不能切换模型"); await s.control({ subtype: "set_model", model: p.modelId }); s.model = p.modelId; result = {}; }
        else throw new Error("Claude 桥接尚不支持此方法");
      }
      if (m.id != null) send({ id: m.id, result });
    } catch (e) { if (m.id != null) send({ id: m.id, error: { code: -32000, message: e.message } }); }
  };
  const input = readline.createInterface({ input: process.stdin });
  input.on("line", line => { try { void handle(JSON.parse(line)); } catch (_) { send({ id: null, error: { code: -32700, message: "Invalid JSON" } }); } });
  const close = () => { cancelWaiters(); for (const s of sessions.values()) s.close(); };
  input.on("close", close); process.on("SIGINT", () => { close(); process.exit(0); }); process.on("SIGTERM", () => { close(); process.exit(0); });
}

module.exports = { ClaudeSession, nativeCommand, mcpConfig, normalizeAskUserQuestions, runStdio };
if (require.main === module) runStdio({ command: process.argv[2], executionMode: (process.argv.find(x => x.startsWith("--execution-mode=")) || "--execution-mode=read-only").split("=")[1] });
