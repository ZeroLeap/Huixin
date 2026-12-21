"use strict";

// 把官方 `agy` print 模式桥成 ACP JSON-RPC stdio。
// agy 1.3.5 print/stream-json bridge. Resume only the conversation_id emitted
// by this ACP session; never use the cwd-global --continue selection.

const { spawn, spawnSync } = require("child_process");
const readline = require("readline");
const os = require("os");
const path = require("path");
const { redactString } = require("../../probes/lib/redact");

const AGY = process.env.AGY_BIN || (process.platform === "win32"
  ? path.join(os.homedir(), "AppData", "Local", "agy", "bin", "agy.EXE")
  : "agy");

let rpcId = 0;
const sessions = new Map();
let modelsCache = null;
let metadataOnlyClient = false;

function send(msg) {
  const line = JSON.stringify({ jsonrpc: "2.0", ...msg });
  process.stdout.write(line + "\n");
}

function ok(id, result) {
  send({ id, result });
}

function fail(id, code, message) {
  send({ id, error: { code, message } });
}

function parseModels(text) {
  const models = [];
  for (const raw of String(text || "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || /^fetching/i.test(line) || /^usage of/i.test(line)) continue;
    const parts = line.split(/\t+/);
    const id = (parts[0] || "").trim();
    if (!id || (/\s/.test(id) && !parts[1])) continue;
    const name = (parts[1] || id).trim();
    if (!/^[a-z0-9][a-z0-9._+-]*$/i.test(id)) continue;
    models.push({ id, name });
  }
  return models;
}

function splitModelEffort(id) {
  const s = String(id || "");
  const m = s.match(/^(.*)-(minimal|low|medium|high|xhigh|max)$/i);
  if (!m) return { family: s, effort: null };
  return { family: m[1], effort: m[2].toLowerCase() };
}

function groupAgyModels(list) {
  const families = new Map();
  for (const m of list || []) {
    const { family, effort } = splitModelEffort(m.id);
    if (!families.has(family)) {
      const baseName = String(m.name || family).replace(/\s*\((low|medium|high|xhigh|minimal)\)\s*$/i, "").trim();
      families.set(family, {
        id: family,
        model: family,
        name: baseName || family,
        supportedEfforts: [],
        variants: {},
        isDefault: false,
      });
    }
    const f = families.get(family);
    if (effort) {
      f.variants[effort] = m.id;
      if (!f.supportedEfforts.some((e) => e.id === effort)) f.supportedEfforts.push({ id: effort, name: effort });
    }
  }
  return [...families.values()].map((f) => {
    f.efforts = f.supportedEfforts.map((e) => e.id);
    f.defaultEffort = f.variants.high ? "high" : (f.supportedEfforts[0] && f.supportedEfforts[0].id) || null;
    return f;
  });
}

function listAgyModels() {
  if (modelsCache) return modelsCache;
  const r = spawnSync(AGY, ["models"], {
    encoding: "utf8",
    timeout: 25000,
    windowsHide: true,
    shell: process.platform === "win32" && /\.(cmd|bat)$/i.test(String(AGY)),
    env: process.env,
  });
  const text = String(r.stdout || "") + "\n" + String(r.stderr || "");
  modelsCache = parseModels(text);
  return modelsCache;
}

function listModels() {
  return listAgyModels();
}

function extractText(prompt) {
  if (typeof prompt === "string") return prompt;
  if (!Array.isArray(prompt)) return "";
  return prompt.map((b) => {
    if (!b) return "";
    if (typeof b === "string") return b;
    if (b.type === "text") return b.text || "";
    return "";
  }).join("");
}

function modelState(preferred) {
  const availableModels = listModels();
  const hasPreferred = Boolean(preferred && availableModels.some((m) => m && m.id === preferred));
  return {
    availableModels,
    currentModelId: hasPreferred ? preferred : ((availableModels[0] && availableModels[0].id) || null),
  };
}

function handleInitialize(id, params) {
  const fsCaps = params && params.clientCapabilities && params.clientCapabilities.fs;
  metadataOnlyClient = Boolean(fsCaps && fsCaps.readTextFile === false && fsCaps.writeTextFile === false);
  ok(id, {
    protocolVersion: 1,
    agentInfo: { name: "antigravity", version: "agy-shim" },
    agentCapabilities: {
      loadSession: false,
      promptCapabilities: { image: false, audio: false, embeddedContext: false },
    },
    authMethods: [],
  });
}

function handleSessionNew(id, params) {
  const sid = "agy-" + (++rpcId);
  const yolo = Boolean(params && params._meta && params._meta.yoloMode) || process.env.AGY_YOLO === "1";
  const requested = (params && (params.model || (params._meta && params._meta.model))) || null;
  // Avoid blocking 5+ seconds running `agy models` synchronously on every real
  // conversation start when the caller already passed an explicit model ID.
  const models = (!metadataOnlyClient && requested && !modelsCache)
    ? { availableModels: [{ id: requested, name: requested }], currentModelId: requested }
    : modelState(requested);
  const chosen = requested || models.currentModelId;
  const effort = (params && (params.effort || (params._meta && params._meta.effort))) || null;
  sessions.set(sid, {
    id: sid,
    cwd: (params && params.cwd) || process.cwd(),
    attempted: false,
    conversationId: null,
    yolo,
    model: chosen,
    effort,
    child: null,
  });
  ok(id, { sessionId: sid, models });
}

function handleSetModel(id, params) {
  const sid = params && params.sessionId;
  const session = sessions.get(sid);
  if (!session) return fail(id, -32001, "unknown session");
  const modelId = params && (params.modelId || params.model);
  if (typeof modelId !== "string" || !modelId.trim()) return fail(id, -32602, "missing modelId");
  const nextModel = modelId.trim();
  if (modelsCache || metadataOnlyClient) {
    const availableModels = listModels();
    if (availableModels.length && !availableModels.some((m) => m && m.id === nextModel)) {
      return fail(id, -32602, "unknown model: " + nextModel);
    }
  }
  session.model = nextModel;
  const effort = params && params._meta && typeof params._meta.reasoningEffort === "string" && params._meta.reasoningEffort.trim();
  if (effort) session.effort = effort;
  const models = modelsCache
    ? modelState(session.model)
    : { availableModels: [{ id: session.model, name: session.model }], currentModelId: session.model };
  ok(id, { models });
}

function handlePrompt(id, params) {
  const sid = params && params.sessionId;
  const session = sessions.get(sid);
  if (!session) return fail(id, -32001, "unknown session");
  if (session.child) return fail(id, -32600, "当前会话仍在执行，请等待完成或停止");
  if (session.attempted && !session.conversationId) {
    return fail(id, -32002, "上一轮未返回原生会话 ID，无法安全接续，请新建会话交接");
  }
  // This print-mode bridge advertises text only. Reject unsupported blocks
  // before spawning so a mixed prompt cannot succeed after silently losing data.
  if (Array.isArray(params && params.prompt) && params.prompt.some((block) =>
    typeof block !== "string" && (!block || block.type !== "text" || typeof block.text !== "string"))) {
    return fail(id, -32602, "当前 Antigravity CLI 桥接仅支持文字，不支持图片或其他非文字内容；本轮未发送");
  }
  const text = extractText(params && params.prompt).trim();
  if (!text) return fail(id, -32602, "empty prompt");

  const args = [];
  if (session.conversationId) args.push("--conversation", session.conversationId);
  args.push("-p", text, "--output-format", "stream-json");
  let modelId = session.model;
  if (modelId && session.effort && !new RegExp("-" + session.effort + "$", "i").test(modelId)) {
    modelId = modelId + "-" + session.effort;
  }
  if (modelId) args.push("--model", modelId);
  if (session.effort) args.push("--effort", session.effort);
  if (session.yolo) args.push("--dangerously-skip-permissions");

  const child = spawn(AGY, args, {
    cwd: session.cwd,
    env: process.env,
    windowsHide: true,
    shell: process.platform === "win32" && /\.(cmd|bat)$/i.test(String(AGY)),
    stdio: ["ignore", "pipe", "pipe"],
  });
  session.child = child;
  session.attempted = true;
  session.cancelRequested = false;
  let acc = "";
  let diagnostic = "";
  let terminal = null;
  let usage = null;
  let protocolError = null;
  let settled = false;
  let timedOut = false;
  const emitText = (text) => {
    if (!text || settled) return;
    acc += text;
    send({
      method: "session/update",
      params: {
        sessionId: sid,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
      },
    });
  };
  const emitThought = (text) => {
    if (!text || settled) return;
    send({
      method: "session/update",
      params: {
        sessionId: sid,
        update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text } },
      },
    });
  };
  const lines = readline.createInterface({ input: child.stdout });
  lines.on("line", (line) => {
    if (settled || !String(line).trim()) return;
    let event;
    try { event = JSON.parse(line); }
    catch (_) { protocolError = "Antigravity 未返回有效的 stream-json 数据，请检查 CLI 版本"; return; }
    const payload = event.event === "result" ? event.result : event.event === "step_update" ? event.step_update : event;
    if (!payload || typeof payload !== "object") { protocolError = "Antigravity 返回的流事件格式无效"; return; }
    const nativeId = event.conversation_id || payload.conversation_id;
    if (nativeId != null) {
      if (typeof nativeId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,200}$/.test(nativeId)) {
        protocolError = "Antigravity 返回的会话 ID 无效";
        return;
      }
      if (session.conversationId && nativeId !== session.conversationId) {
        protocolError = "Antigravity 返回了其他会话的事件，已拒绝混入当前上下文";
        return;
      }
      session.conversationId = nativeId;
    }
    if (protocolError) return;
    if (event.event === "step_update") {
      const thoughtDelta = typeof payload.thinking_delta === "string" ? payload.thinking_delta
        : typeof payload.thought_delta === "string" ? payload.thought_delta
        : (payload.step_type === "agent_thought" || payload.step_type === "thinking") && typeof payload.text_delta === "string" ? payload.text_delta : "";
      if (thoughtDelta) emitThought(thoughtDelta);
      if (payload.step_type === "agent_response" && typeof payload.text_delta === "string") {
        emitText(payload.text_delta);
      }
    }
    if (event.event === "result") {
      terminal = payload;
      const reportedUsage = payload.usage || event.usage || payload.stats || payload.usage_metadata || payload.token_usage || null;
      if (reportedUsage && typeof reportedUsage === "object") usage = reportedUsage;
      // The final response repeats streamed deltas; only fill a missing suffix.
      if (typeof payload.response === "string" && payload.response.startsWith(acc)) emitText(payload.response.slice(acc.length));
    }
  });
  child.stderr.on("data", (buf) => { diagnostic = (diagnostic + buf.toString("utf8")).slice(-4000); });
  const finish = (error, reason) => {
    if (settled) return;
    settled = true;
    if (error) fail(id, -32002, redactString(String(error)));
    else ok(id, { stopReason: reason, ...(usage ? { usage } : {}) });
  };
  const timer = setTimeout(() => {
    timedOut = true;
    finish("Antigravity 回合超时，执行结果未确认");
    try { child.kill(); } catch (_) {}
  }, 5 * 60 * 1000);
  child.on("close", (code, signal) => {
    clearTimeout(timer);
    lines.close();
    session.child = null;
    if (session.cancelRequested) return finish(null, "cancelled");
    if (timedOut) return finish("Antigravity 回合超时，执行结果未确认");
    if (protocolError) return finish(protocolError);
    if (code !== 0 || signal) return finish(`Antigravity 进程异常退出（${signal || code}），执行结果未确认${diagnostic ? "：" + diagnostic : ""}`);
    if (!terminal) return finish("Antigravity 未返回明确的回合结果，执行结果未确认");
    if (terminal.status !== "SUCCESS") return finish(terminal.error || `Antigravity 回合未成功：${terminal.status || "未知状态"}`);
    if (!session.conversationId) return finish("Antigravity 未返回原生会话 ID，无法确认上下文归属");
    finish(null, "end_turn");
  });
  child.on("error", (err) => {
    clearTimeout(timer);
    finish(String(err.message || err));
  });
}

function handleCancel(params) {
  const session = sessions.get(params && params.sessionId);
  if (session && session.child) {
    session.cancelRequested = true;
    try { session.child.kill(); } catch (_) {}
  }
}

function startStdio() {
  const rl = readline.createInterface({ input: process.stdin });
  rl.on("line", (line) => {
    const raw = String(line || "").trim();
    if (!raw) return;
    let msg;
    try { msg = JSON.parse(raw); } catch (_) { return; }
    const id = msg.id;
    const method = msg.method;
    const params = msg.params || {};
    try {
      if (method === "initialize") handleInitialize(id, params);
      else if (method === "session/new") handleSessionNew(id, params);
      else if (method === "session/set_model") handleSetModel(id, params);
      else if (method === "session/prompt") handlePrompt(id, params);
      else if (method === "session/cancel") { handleCancel(params); if (id != null) ok(id, {}); }
      else if (method === "authenticate") ok(id, {});
      else if (id != null) fail(id, -32601, "Method not found: " + method);
    } catch (err) {
      if (id != null) fail(id, -32000, String(err && err.message || err));
    }
  });
}

if (require.main === module) startStdio();

module.exports = { parseModels, extractText, startStdio, listAgyModels, groupAgyModels, splitModelEffort };
