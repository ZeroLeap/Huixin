"use strict";

const { newId } = require("./store");

const PERMISSIONS = "item/permissions/requestApproval";
const ELICITATION = "mcpServer/elicitation/request";
const own = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
const record = (value) => Boolean(value && typeof value === "object" && !Array.isArray(value));
const clone = (value) => JSON.parse(JSON.stringify(value));
const error = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode, code: -32602 });
const cancelResult = (kind) => kind === "permissions" ? { permissions: {}, scope: "turn" }
  : { action: "cancel", content: null, _meta: null };

function keys(value, allowed, label) {
  if (!record(value) || Object.keys(value).some((key) => !allowed.includes(key))) throw error(`${label}含不支持的字段`);
}

function permissionProfile(value) {
  keys(value, ["network", "fileSystem"], "权限请求");
  if (value.network != null) {
    keys(value.network, ["enabled"], "网络权限");
    if (value.network.enabled != null && typeof value.network.enabled !== "boolean") throw error("网络权限无效");
  }
  if (value.fileSystem != null) {
    keys(value.fileSystem, ["read", "write", "entries", "globScanMaxDepth"], "文件权限（当前只支持明确的读写路径）");
    if (value.fileSystem.entries != null || value.fileSystem.globScanMaxDepth != null) throw error("当前不支持高级文件权限条目，请在原生智能体中处理");
    for (const kind of ["read", "write"]) {
      const paths = value.fileSystem[kind];
      if (paths != null && (!Array.isArray(paths) || paths.length > 100 || paths.some((p) => typeof p !== "string" || !p.trim() || p.length > 4096 || p.includes("\0")))) {
        throw error("文件权限路径无效");
      }
    }
  }
  return clone(value);
}

function permissionSubset(subset, requested) {
  const validated = permissionProfile(subset);
  if (validated.network && validated.network.enabled === true && !(requested.network && requested.network.enabled === true)) {
    throw error("不能授予智能体未请求的网络权限");
  }
  for (const kind of ["read", "write"]) {
    const granted = validated.fileSystem && validated.fileSystem[kind] || [];
    const wanted = requested.fileSystem && requested.fileSystem[kind] || [];
    if (granted.some((p) => !wanted.includes(p))) throw error("只能授予请求中已列出的文件路径权限");
  }
  return validated;
}

function enumValues(schema, arrayItems) {
  if (Array.isArray(schema.enum)) {
    if (!schema.enum.length || schema.enum.some((s) => typeof s !== "string") || new Set(schema.enum).size !== schema.enum.length) throw error("表单枚举选项无效");
    return schema.enum;
  }
  const entries = arrayItems ? schema.anyOf : schema.oneOf;
  if (!Array.isArray(entries) || !entries.length) throw error("表单枚举结构不受支持");
  for (const entry of entries) {
    keys(entry, ["const", "title"], "枚举选项");
    if (typeof entry.const !== "string" || (entry.title != null && typeof entry.title !== "string")) throw error("表单枚举选项无效");
  }
  const values = entries.map((entry) => entry.const);
  if (new Set(values).size !== values.length) throw error("表单枚举选项重复");
  return values;
}

function finiteConstraint(schema, key, integer) {
  if (!own(schema, key) || schema[key] === null) return;
  const value = schema[key];
  if (typeof value !== "number" || !Number.isFinite(value) || (integer && (!Number.isInteger(value) || value < 0))) throw error(`表单约束 ${key} 无效`);
}

const DANGEROUS_KEY = new Set(["__proto__", "prototype", "constructor"]);

function formSchema(value) {
  keys(value, ["type", "$schema", "properties", "required", "additionalProperties"], "表单 Schema");
  if (value.type !== "object" || !record(value.properties) || Object.keys(value.properties).length > 50
    || (value.$schema != null && typeof value.$schema !== "string")
    || (own(value, "additionalProperties") && value.additionalProperties !== false)) throw error("不支持这个表单 Schema");
  const required = value.required || [];
  if (!Array.isArray(required) || required.some((key) => typeof key !== "string" || !own(value.properties, key)) || new Set(required).size !== required.length) throw error("表单必填字段无效");
  for (const [name, property] of Object.entries(value.properties)) {
    if (!name || name.length > 200 || DANGEROUS_KEY.has(name) || !record(property)) throw error("表单字段无效");
    const common = ["type", "title", "description", "default"];
    const type = property.type;
    if (type === "string") {
      keys(property, [...common, "minLength", "maxLength", "format", "enum", "enumNames", "oneOf"], "文本字段");
      finiteConstraint(property, "minLength", true); finiteConstraint(property, "maxLength", true);
      if (property.minLength != null && property.maxLength != null && property.minLength > property.maxLength) throw error("文本长度约束无效");
      if (property.format != null && !["email", "uri", "date", "date-time"].includes(property.format)) throw error("不支持这个文本格式");
      if (own(property, "enum") || own(property, "oneOf")) {
        if (own(property, "enum") && own(property, "oneOf")) throw error("不支持混合枚举结构");
        const values = enumValues(property);
        if (property.enumNames != null && (!Array.isArray(property.enumNames) || property.enumNames.length !== values.length || property.enumNames.some((s) => typeof s !== "string"))) throw error("枚举显示名称无效");
      } else if (property.enumNames != null) throw error("枚举显示名称缺少枚举选项");
    } else if (type === "number" || type === "integer") {
      keys(property, [...common, "minimum", "maximum"], "数值字段");
      finiteConstraint(property, "minimum", false); finiteConstraint(property, "maximum", false);
      if (property.minimum != null && property.maximum != null && property.minimum > property.maximum) throw error("数值范围约束无效");
    } else if (type === "boolean") {
      keys(property, common, "布尔字段");
    } else if (type === "array") {
      keys(property, [...common, "items", "minItems", "maxItems"], "多选字段");
      keys(property.items, ["type", "enum", "anyOf"], "多选选项");
      if (property.items.type != null && property.items.type !== "string") throw error("仅支持字符串多选字段");
      if (own(property.items, "enum") && own(property.items, "anyOf")) throw error("不支持混合多选结构");
      enumValues(property.items, true);
      finiteConstraint(property, "minItems", true); finiteConstraint(property, "maxItems", true);
      if (property.minItems != null && property.maxItems != null && property.minItems > property.maxItems) throw error("多选数量约束无效");
    } else throw error("不支持这个字段类型，请在原生智能体中处理");
    for (const field of ["title", "description"]) if (property[field] != null && typeof property[field] !== "string") throw error("表单描述无效");
  }
  return clone(value);
}

function validateFormat(value, format) {
  if (!format) return true;
  if (format === "email") return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
  if (format === "uri") { try { return Boolean(new URL(value).protocol); } catch (_) { return false; } }
  if (format === "date") return /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value) && Number.isFinite(Date.parse(value));
}

function formContent(content, schema) {
  if (!record(content) || Object.keys(content).some((key) => !own(schema.properties, key))) throw error("表单回答含未知字段或格式无效");
  for (const key of schema.required || []) if (!own(content, key)) throw error("请填写所有必填字段");
  if (JSON.stringify(content).length > 128000) throw error("表单回答过长");
  for (const [name, value] of Object.entries(content)) {
    const property = schema.properties[name];
    if (property.type === "string") {
      if (typeof value !== "string" || value.length > 16000 || [...value].length < (property.minLength || 0)
        || (property.maxLength != null && [...value].length > property.maxLength) || !validateFormat(value, property.format)) throw error(`字段 ${name} 的文本格式无效`);
      if ((property.enum || property.oneOf) && !enumValues(property).includes(value)) throw error(`字段 ${name} 必须选择提供的选项`);
    } else if (property.type === "number" || property.type === "integer") {
      if (typeof value !== "number" || !Number.isFinite(value) || (property.type === "integer" && !Number.isInteger(value))
        || (property.minimum != null && value < property.minimum) || (property.maximum != null && value > property.maximum)) throw error(`字段 ${name} 的数值超出范围`);
    } else if (property.type === "boolean") {
      if (typeof value !== "boolean") throw error(`字段 ${name} 必须为布尔值`);
    } else if (property.type === "array") {
      const values = enumValues(property.items, true);
      if (!Array.isArray(value) || value.some((v) => typeof v !== "string" || !values.includes(v)) || new Set(value).size !== value.length
        || value.length < (property.minItems || 0) || (property.maxItems != null && value.length > property.maxItems)) throw error(`字段 ${name} 的多选回答无效`);
    }
  }
  return clone(content);
}

function safeUrl(value) {
  try {
    const url = new URL(value);
    if (typeof value !== "string" || !["http:", "https:"].includes(url.protocol) || url.username || url.password) throw new Error();
    return value;
  } catch (_) { throw error("不支持这个外部交互链接，仅允许 HTTP 或 HTTPS 链接"); }
}

function cancelledWire(origin, kind) {
  if (origin === "grok") return { outcome: "cancel" };
  if (origin === "antigravity") return { action: "cancel" };
  return cancelResult(kind);
}

function answeredWire(origin, kind, action, content, permissions) {
  if (origin === "antigravity") return action === "accept" ? { action, content } : { action };
  if (origin === "grok") {
    if (action === "decline") return { outcome: "decline" };
    if (action === "cancel") return { outcome: "cancel" };
    return kind === "mcpForm" && content != null ? { outcome: "accept", content } : { outcome: "accept" };
  }
  if (kind === "permissions") return permissions;
  return { action, content: action === "accept" && kind === "mcpForm" ? content : null, _meta: null };
}

function typedId(id) {
  if (typeof id === "string" && id) return id;
  if (typeof id === "number" && Number.isFinite(id)) return id;
  throw error("交互请求 ID 无效");
}

function attachInteractionRequests(relay) {
  function commit(session, rollback) {
    const { rev, updatedAt } = session;
    try {
      relay.touchSession(session);
      relay.saveNow();
    } catch (failure) {
      session.rev = rev;
      session.updatedAt = updatedAt;
      rollback();
      throw failure;
    }
  }
  function warn(session, code) {
    if (relay.recordRuntimeWarning) relay.recordRuntimeWarning(session.id, code);
    else process.emitWarning(code);
  }
  function broadcast(session) {
    // An SSE failure cannot roll back an already committed RPC decision.
    try { relay.emitSession(session); }
    catch { warn(session, "INTERACTION_BROADCAST_FAILED"); }
  }
  function publish(session, control = false) {
    relay.touchSession(session);
    if (control && relay.persistControlState) relay.persistControlState();
    else relay.saveNow();
    broadcast(session);
  }
  function settle(job, pending, result) {
    job.pendingInteractionRequests.delete(pending.card.id);
    if (pending.timer) clearTimeout(pending.timer);
    pending.resolve(result);
  }
  function expire(job, pending, reason) {
    if (job.pendingInteractionRequests?.get(pending.card.id) !== pending) return false;
    pending.card.status = "expired";
    pending.card.decisionReason = reason;
    pending.card.finishedAt = relay.now();
    settle(job, pending, cancelledWire(pending.origin, pending.card.kind));
    return true;
  }
  relay._expireInteractionRequests = function (job, reason) {
    if (!job || !job.pendingInteractionRequests || !job.pendingInteractionRequests.size) return;
    let changed = false;
    for (const pending of [...job.pendingInteractionRequests.values()]) {
      changed = expire(job, pending, reason) || changed;
    }
    const session = relay.store.state.sessions[job.sessionId];
    if (changed && session) publish(session, true);
  };
  relay._resolveInteractionRequest = function (job, params) {
    if (!job || !job.pendingInteractionRequests || !params || params.threadId !== job.nativeId) return;
    for (const pending of job.pendingInteractionRequests.values()) {
      if (pending.origin !== "codex" || pending.card.requestId !== params.requestId || pending.nativeSessionId !== params.threadId) continue;
      if (expire(job, pending, "resolved")) {
        const session = relay.store.state.sessions[job.sessionId];
        if (session) publish(session, true);
      }
      break;
    }
  };
  relay._completeGrokElicitation = function (job, params) {
    if (!job || !record(params) || typeof params.sessionId !== "string" || params.sessionId !== job.nativeId) return;
    if (typeof params.elicitationId !== "string" || !params.elicitationId) return;
    const session = relay.store.state.sessions[job.sessionId];
    const message = session && session.messages.find((item) => item.id === job.agentMsgId);
    if (!message || !Array.isArray(message.interactionRequests)) return;
    let changed = false;
    for (const card of message.interactionRequests) {
      if (!card || card.origin !== "grok" || card.kind !== "mcpUrl" || card.elicitationId !== params.elicitationId) continue;
      if (params.serverName != null && card.serverName !== params.serverName) continue;
      card.externalStatus = "completed";
      card.externalCompletedAt = relay.now();
      changed = true;
    }
    if (changed) publish(session);
  };
  relay._waitInteractionRequest = function (sessionId, engine, req, adapter) {
    const params = req && req.params;
    const origin = req?.origin === "grok" || req?.origin === "antigravity" ? req.origin : "codex";
    const permission = origin === "codex" && req && req.method === PERMISSIONS;
    const kind = permission ? "permissions" : params && params.mode === "url" ? "mcpUrl" : "mcpForm";
    const job = relay.getJob(sessionId);
    if (!job || job.stopRequested || relay.closing || !job.consumeEvents) return Promise.resolve(cancelledWire(origin, kind));
    if (job.adapter !== adapter || job.engine !== engine) throw error("交互请求与当前智能体或会话不匹配");
    if (origin === "codex" && (job.protocol !== "codex" || !record(params) || ![PERMISSIONS, ELICITATION].includes(req.method))) {
      throw error("交互请求与当前智能体或会话不匹配");
    }
    if (origin === "grok" && (job.engine !== "grok" || req.method !== "x.ai/mcp/elicit" || !record(params))) {
      throw error("交互请求与当前智能体或会话不匹配");
    }
    if (origin === "antigravity" && (job.engine !== "antigravity" || job.protocol !== "acp"
      || adapter.antigravityTransport !== "native-acp" || req.method !== "elicitation/create"
      || !req.turnId || req.turnId !== adapter.promptToken?.id || !record(params) || params.mode !== "form"
      || relay.getSession(sessionId).managedOrigin)) throw error("表单请求与当前 Antigravity 会话或轮次不匹配");
    typedId(req && req.id);
    const nativeSessionId = origin === "codex" ? params.threadId : params.sessionId;
    if (typeof nativeSessionId !== "string" || !nativeSessionId || nativeSessionId !== job.nativeId) throw error("交互请求与当前会话不匹配");
    const activeTurnId = job.turnId || (adapter.activeTurn && adapter.activeTurn.id) || null;
    if (permission) {
      if (!activeTurnId || params.turnId !== activeTurnId || typeof params.itemId !== "string" || !params.itemId) throw error("交互请求与当前轮次不匹配");
    } else if (origin === "codex" && params.turnId != null && activeTurnId && params.turnId !== activeTurnId) {
      throw error("交互请求与当前轮次不匹配");
    }
    const session = relay.getSession(sessionId);
    const message = session.messages.find((item) => item.id === job.agentMsgId);
    if (!message || message.status !== "streaming") return Promise.resolve(cancelledWire(origin, kind));
    // A null Codex turnId is session-scoped. Do not bind it to whatever turn happens to be active,
    // or a later turn id would reject the original answer.
    const nativeTurnId = origin === "grok"
      ? (typeof params.toolCallId === "string" ? params.toolCallId : "")
      : origin === "antigravity" ? req.turnId : (typeof params.turnId === "string" && params.turnId ? params.turnId : null);
    if (origin === "grok" && nativeTurnId) {
      for (const existing of job.pendingInteractionRequests.values()) {
        if (existing.origin === "grok" && existing.card && existing.card.toolCallId === nativeTurnId) {
          throw error("同一工具调用已有未完成的交互请求");
        }
      }
    }
    const requestKey = `${origin}:${typeof req.id}:${req.id}:${nativeTurnId || ""}`;
    if (job.interactionRequestIds.has(requestKey)) throw error("交互请求 ID 重复");
    job.interactionRequestIds.add(requestKey);
    if (origin === "codex" && activeTurnId) job.turnId = activeTurnId;
    const generation = job.runtimeGeneration == null ? (job.startedAt || null) : job.runtimeGeneration;
    const card = {
      id: newId("ir"), kind, origin, requestId: req.id, turnId: nativeTurnId || null,
      status: "pending", isBlocking: true, createdAt: relay.now(),
    };
    try {
      if (permission) {
        card.itemId = params.itemId;
        card.reason = typeof params.reason === "string" ? params.reason.slice(0, 16000) : "";
        card.cwd = typeof params.cwd === "string" ? params.cwd : "";
        card.permissions = permissionProfile(params.permissions);
      } else if (origin === "antigravity") {
        if (typeof params.message !== "string" || !params.message.trim()) throw error("Antigravity 表单缺少问题说明");
        card.serverName = "Antigravity";
        card.message = params.message.slice(0, 16000);
        card.requestedSchema = formSchema(params.requestedSchema);
        if (typeof params.toolCallId === "string") card.toolCallId = params.toolCallId.slice(0, 200);
      } else if (origin === "grok") {
        keys(params, ["sessionId", "toolCallId", "serverName", "message", "mode", "requestedSchema", "url", "elicitationId"], "Grok MCP 表单");
        if (typeof params.toolCallId !== "string" || !params.toolCallId || typeof params.serverName !== "string" || !params.serverName || typeof params.message !== "string") {
          throw error("Grok MCP 表单缺少工具调用、服务名称或说明");
        }
        card.serverName = params.serverName.slice(0, 200);
        card.message = params.message.slice(0, 16000);
        card.toolCallId = params.toolCallId;
        if (params.mode === "form") {
          if (params.url != null || params.elicitationId != null) throw error("Grok 表单模式不能同时携带链接字段");
          card.requestedSchema = params.requestedSchema == null
            ? formSchema({ type: "object", properties: {}, additionalProperties: false })
            : formSchema(params.requestedSchema);
        } else if (params.mode === "url") {
          if (params.requestedSchema != null) throw error("Grok 链接模式不能携带表单 Schema");
          if (typeof params.elicitationId !== "string" || !params.elicitationId) throw error("Grok 链接交互缺少 elicitationId");
          card.url = safeUrl(params.url);
          card.elicitationId = params.elicitationId;
        } else throw error("不支持这个 Grok MCP 表单类型，请在原生智能体中处理");
      } else {
        if (typeof params.serverName !== "string" || !params.serverName || typeof params.message !== "string") throw error("MCP 交互缺少服务名称或说明");
        card.serverName = params.serverName.slice(0, 200); card.message = params.message.slice(0, 16000);
        if (params.mode === "form") card.requestedSchema = formSchema(params.requestedSchema);
        else if (params.mode === "url") {
          card.url = safeUrl(params.url);
          if (typeof params.elicitationId === "string") card.elicitationId = params.elicitationId;
        } else throw error("不支持这个 MCP 表单模式，请在原生智能体中处理");
      }
    } catch (failure) {
      card.status = "unsupported"; card.unsupportedReason = failure.message; card.finishedAt = relay.now();
    }
    if (!Array.isArray(message.interactionRequests)) message.interactionRequests = [];
    message.interactionRequests.push(card);
    try {
      commit(session, () => {
        const index = message.interactionRequests.indexOf(card);
        if (index !== -1) message.interactionRequests.splice(index, 1);
        job.interactionRequestIds.delete(requestKey);
      });
    } catch (failure) {
      return Promise.reject(failure);
    }
    if (card.status === "unsupported") {
      broadcast(session);
      return Promise.resolve(cancelledWire(origin, kind));
    }
    return new Promise((resolve) => {
      const pending = {
        card, adapter, origin, nativeSessionId, nativeTurnId: nativeTurnId || null, generation, engine,
        resolve(result) { resolve(result); },
      };
      job.pendingInteractionRequests.set(card.id, pending);
      const timeoutMs = Number(relay.interactionTimeoutMs);
      if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        pending.timer = setTimeout(() => {
          // A timeout must release the RPC even while the store is read-only.
          if (!expire(job, pending, "timeout")) return;
          try { publish(session, true); }
          catch { warn(session, "INTERACTION_TIMEOUT_PUBLISH_FAILED"); }
        }, timeoutMs);
      }
      broadcast(session);
    });
  };
  function resolveTargetSessionId(sessionId, id) {
    const directJob = relay.getJob(sessionId);
    if (directJob && directJob.pendingInteractionRequests && directJob.pendingInteractionRequests.has(id)) {
      return sessionId;
    }
    const session = relay.getSession(sessionId);
    const lanes = session && session.groupLanes && typeof session.groupLanes === "object"
      ? Object.values(session.groupLanes)
      : [];
    for (const laneId of lanes) {
      if (typeof laneId !== "string" || !laneId || laneId === sessionId) continue;
      const lane = relay.store && relay.store.state && relay.store.state.sessions && relay.store.state.sessions[laneId];
      if (!lane || !lane.groupLane || lane.groupLane.parentSessionId !== session.id) continue;
      const laneJob = relay.getJob(laneId);
      if (laneJob && laneJob.pendingInteractionRequests && laneJob.pendingInteractionRequests.has(id)) {
        return laneId;
      }
    }
    return sessionId;
  }
  relay.respondInteractionRequest = function (sessionId, id, body) {
    const targetSessionId = resolveTargetSessionId(sessionId, id);
    const session = relay.getSession(targetSessionId);
    const job = relay.getJob(targetSessionId);
    const pending = job && job.pendingInteractionRequests && job.pendingInteractionRequests.get(id);
    const generation = job && (job.runtimeGeneration == null ? (job.startedAt || null) : job.runtimeGeneration);
    const disconnected = Boolean(pending && pending.adapter && pending.adapter.client
      && (pending.adapter.client.closed || pending.adapter.client.transportError));
    const turnMismatch = Boolean(pending && job && (
      pending.origin === "codex" && pending.nativeTurnId && job.turnId && job.turnId !== pending.nativeTurnId
      || pending.origin === "antigravity" && pending.adapter.promptToken?.id !== pending.nativeTurnId));
    const replaced = Boolean(pending && job && (job.adapter !== pending.adapter || job.engine !== pending.engine
      || generation !== pending.generation || job.nativeId !== pending.nativeSessionId));
    const stopping = Boolean(pending && job && (job.stopRequested || relay.closing));
    if (!pending || !job || pending.card.status !== "pending" || disconnected || turnMismatch || replaced || stopping) {
      // A late submit must not ride a replaced runtime. Cancel only the original RPC.
      if (pending && job && pending.card.status === "pending" && (disconnected || turnMismatch || replaced || stopping)) {
        const reason = job.stopRequested ? "stop" : relay.closing ? "close" : disconnected ? "disconnect" : turnMismatch ? "turn-ended" : "replaced";
        if (expire(job, pending, reason)) publish(session, true);
      }
      throw error("该交互已处理或失效", 409);
    }
    if (!record(body) || !["accept", "decline", "cancel"].includes(body.action)) throw error("请选择明确的处理方式");
    const card = pending.card;
    let result;
    if (card.kind === "permissions") {
      if (body.action === "accept") {
        if (!["turn", "session"].includes(body.scope)) throw error("请选择本轮或本会话权限范围");
        result = answeredWire(pending.origin, card.kind, body.action, null, { permissions: permissionSubset(body.permissions, card.permissions), scope: body.scope });
      } else result = cancelledWire(pending.origin, card.kind);
    } else {
      const content = body.action === "accept" && card.kind === "mcpForm" ? formContent(body.content, card.requestedSchema) : null;
      result = answeredWire(pending.origin, card.kind, body.action, content, null);
    }
    if (pending.adapter && pending.adapter.client && (pending.adapter.client.closed || pending.adapter.client.transportError)) {
      if (expire(job, pending, "disconnect")) publish(session, true);
      throw error("该交互已处理或失效", 409);
    }
    // Persist only decision metadata. Keep the RPC and its deadline live until
    // the write succeeds, so a failed answer can still be retried or expire.
    const decision = { status: "answered", decisionReason: "user", finishedAt: relay.now(), action: body.action };
    if (card.kind === "permissions") decision.scope = result.scope;
    Object.assign(card, decision);
    commit(session, () => {
      card.status = "pending";
      delete card.decisionReason;
      delete card.finishedAt;
      delete card.action;
      delete card.scope;
    });
    settle(job, pending, result);
    broadcast(session);
    return card;
  };
}

module.exports = { attachInteractionRequests, permissionProfile, permissionSubset, formSchema, formContent };
