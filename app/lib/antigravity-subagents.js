"use strict";

const { redactString } = require("../../probes/lib/redact");

const statuses = new Map(Object.entries({
  IN_PROGRESS: "running", RUNNING: "running", WORKING: "running", IDLE: "idle", REQUIRES_ACTION: "waiting", WAITING: "waiting",
  FAILED: "failed", ERROR: "failed", CANCELLED: "interrupted", CANCELED: "interrupted", STOPPED: "interrupted", KILLED: "killed",
  COMPLETED: "completed", DONE: "completed", PENDING: "queued", ERRORED: "failed", CANCELING: "stopping",
  WAITING_FOR_INPUT: "waiting", WAITING_FOR_DEPENDENTS: "waiting", WAITING_FOR_MESSAGE: "waiting",
}));
const protoStates = ["UNSPECIFIED", "IN_PROGRESS", "IDLE", "REQUIRES_ACTION", "FAILED", "CANCELLED"];
const SUBAGENT_RECEIPT_RE = /^Created the following subagents?:\r?\n([\s\S]+)\r?\nThe subagents? will send you a message when (?:it has|they have) completed (?:its|their) task or require guidance\. There is no need to poll for (?:its|their) responses?\.$/;
const SWARM_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,120}$/;
const FORBIDDEN_IDS = new Set(["__proto__", "constructor", "prototype"]);

function mapStatus(status) {
  const key = typeof status === "number" ? protoStates[status] : String(status || "").trim().toUpperCase().replace(/^STATUS_/, "");
  return statuses.get(key) || "unknown";
}

function mapSwarmState(state, killed, fallback = "unknown") {
  if (killed === true) return "killed";
  if (state == null || state === "") return fallback;
  const key = String(state).trim().toUpperCase().replace(/^STATUS_/, "");
  if (!key) return fallback;
  if (key === "WAITING") return "idle";
  return statuses.get(key) || fallback;
}

function validSwarmName(name) {
  return typeof name === "string" && SWARM_NAME_RE.test(name) && !FORBIDDEN_IDS.has(name);
}

function parseJsonObject(value, depth = 0) {
  if (depth > 3 || value == null) return null;
  if (typeof value === "object" && !Array.isArray(value)) {
    const directKeys = ["status", "members", "workers", "killed", "name", "action", "title"];
    if (directKeys.some((k) => Object.prototype.hasOwnProperty.call(value, k))) return value;
    for (const key of ["output", "text", "result", "stdout", "value"]) {
      if (Object.prototype.hasOwnProperty.call(value, key)) {
        const inner = parseJsonObject(value[key], depth + 1);
        if (inner) return inner;
      }
    }
    return value;
  }
  if (typeof value !== "string" || value.length > 128 * 1024) return null;
  // agy 1.5.23 prefixes tool outputs with Created At / Completed At header lines.
  const trimmed = value.replace(/^(?:\s*(?:Created|Completed)\s+At:\s*[^\r\n]*\r?\n)+/i, "").trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parseJsonObject(parsed, depth + 1) || parsed;
  } catch { return null; }
}

function swarmInputFallback(call, parentId) {
  if (!call || !validSwarmName(call.name) || call.name === "coordinator") return null;
  const entries = new Map();
  if (call.action === "add") {
    const count = Array.isArray(call.tasks) && call.tasks.length > 0
      ? Math.min(call.tasks.length, 128)
      : (Number.isInteger(call.n) && call.n > 1 ? Math.min(call.n, 128) : 0);
    if (count > 0) {
      for (let i = 1; i <= count; i++) {
        const workerName = `${call.name}-${i}`;
        const childId = "swarm:" + workerName;
        if (validSwarmName(workerName) && childId !== parentId) {
          entries.set(childId, { status: "running", title: workerName });
        }
      }
    } else {
      const childId = "swarm:" + call.name;
      if (childId !== parentId) entries.set(childId, { status: "running", title: call.name });
    }
  } else if (call.action === "kill") {
    const childId = "swarm:" + call.name;
    if (childId !== parentId) entries.set(childId, { status: "killed", title: call.name });
  }
  return entries.size ? entries : null;
}

function swarmEntries(raw, callAction, parentId) {
  const result = parseJsonObject(raw);
  if (!result) return null;
  const resultAction = typeof result.action === "string" ? result.action.trim().toLowerCase() : null;
  const action = callAction || resultAction;
  if (action === "title" || action === "models" || resultAction === "title" || resultAction === "models") return null;

  const entries = new Map();
  const addEntry = (item, defaultStatus, forceStatus) => {
    const isObj = item && typeof item === "object" && !Array.isArray(item);
    const name = typeof item === "string" ? item : isObj ? item.name : null;
    const role = isObj ? item.role : null;
    if (role === "coordinator" || name === "coordinator" || !validSwarmName(name)) return;
    const childId = "swarm:" + name;
    if (childId === parentId) return;
    const status = forceStatus || mapSwarmState(isObj ? item.state : null, isObj ? item.killed : false, defaultStatus);
    entries.set(childId, { status, title: name });
  };

  const resultStatus = typeof result.status === "string" ? result.status.trim().toLowerCase() : null;
  if (resultStatus === "added") {
    const batch = Array.isArray(result.members) ? result.members : Array.isArray(result.workers) ? result.workers : null;
    if (batch && batch.length) {
      for (const worker of batch.slice(0, 128)) addEntry(worker, "running");
    } else if (typeof result.name === "string") {
      addEntry({ name: result.name, role: result.role, state: result.state, killed: result.killed }, "running");
    }
  } else if (resultStatus === "killed" || (action === "kill" && result.killed === true)) {
    const batch = Array.isArray(result.killed) ? result.killed : Array.isArray(result.members) ? result.members : null;
    if (batch && batch.length) {
      for (const worker of batch.slice(0, 128)) addEntry(worker, "killed", "killed");
    } else if (typeof result.name === "string") {
      addEntry({ name: result.name, role: result.role }, "killed", "killed");
    }
  } else if (Array.isArray(result.members)) {
    for (const member of result.members.slice(0, 128)) {
      if (!member || typeof member !== "object" || Array.isArray(member)) continue;
      addEntry(member, "unknown");
    }
  }
  return entries.size ? entries : null;
}

// Antigravity's native list tool renders its own JSON below this header. Peer
// lists belong to a different parent, and arbitrary tool prose has no identity.
function resultRows(result, tool, call) {
  if (typeof result === "string") {
    if (result.length > 128 * 1024) return null;
    let json = result.trim();
    if (tool === "invoke_subagent" && /^Created the following subagents?:/.test(json)) {
      // agy 1.5.22's InvokeSubagentStringConverter writes one protojson
      // SubagentResult per child, joined with newlines, between these markers.
      const receipt = SUBAGENT_RECEIPT_RE.exec(json);
      if (!receipt) return null;
      try {
        return receipt[1].trim().split(/(?<=})[ \t]*\r?\n(?=\s*{)/).map(value => {
          const child = JSON.parse(value);
          const role = [child?.role, child?.name, child?.typeName, child?.type_name, child?.type, call?.role]
            .find(v => typeof v === "string" && v.trim());
          const rawStatus = child?.state ?? child?.status;
          return {
            conversationId: child?.conversationId ?? child?.conversation_id ?? child?.interactionId ?? child?.interaction_id,
            ...(rawStatus !== undefined && rawStatus !== null ? { status: rawStatus } : {}),
            ...(role ? { role } : {}),
          };
        });
      } catch { return null; }
    }
    if (tool === "manage_subagents") json = json.replace(/^You have \d+ active subagent\(s\):\s*/i, "");
    if (!/^[\[{]/.test(json)) return null;
    try { result = JSON.parse(json); } catch { return null; }
  }
  const rows = Array.isArray(result) ? result : result?.subagents || (tool === "invoke_subagent" && result?.results);
  return Array.isArray(rows) ? rows : null;
}

function observeAntigravityAgents(update, parentId, calls, order) {
  const id = update.toolCallId || update.tool_call_id;
  if (!parentId || typeof id !== "string" || !id) return null;
  const named = /^(?:Run\s+)?(invoke_subagent|manage_subagents|swarm)$/i.exec(String(update.title || "").trim());
  if (named && !calls.has(id)) calls.set(id, { tool: named[1].toLowerCase(), action: null, role: null, name: null, tasks: null, n: null });
  const call = calls.get(id);
  if (!call) return null;
  const rawInput = update.rawInput && typeof update.rawInput === "object" && !Array.isArray(update.rawInput) ? update.rawInput : null;
  const action = rawInput?.Action ?? rawInput?.action;
  if (typeof action === "string") call.action = action.trim().toLowerCase();
  if (typeof rawInput?.name === "string" && rawInput.name.trim()) call.name = rawInput.name.trim();
  if (Array.isArray(rawInput?.tasks)) call.tasks = rawInput.tasks.slice(0, 128);
  if (Number.isInteger(rawInput?.n) && rawInput.n > 0) call.n = rawInput.n;
  const rawRole = [rawInput?.Role, rawInput?.role, rawInput?.TypeName, rawInput?.typeName, rawInput?.type_name]
    .find(v => typeof v === "string" && v.trim());
  if (rawRole) call.role = rawRole.trim().slice(0, 240);
  if (call.tool === "manage_subagents" && call.action && !["list", "action_list", "kill", "kill_all", "action_kill", "action_kill_all"].includes(call.action)) return null;
  if (call.tool === "swarm" && (call.action === "title" || call.action === "models")) return null;
  if (update.status === "failed") return null;

  if (call.tool === "swarm") {
    let entries = swarmEntries(update.rawOutput ?? update.raw_output, call.action, parentId);
    if (!entries && Array.isArray(update.content)) {
      for (const block of update.content) {
        const content = block?.type === "content" ? block.content : block;
        if (content?.type === "text" && (entries = swarmEntries(content.text, call.action, parentId))) break;
      }
    }
    // Real agy 1.5.23 ACP tool_call_update for `Run swarm` omits both content
    // and rawOutput, emitting only rawInput on start and status="completed".
    if (!entries && update.status === "completed") {
      entries = swarmInputFallback(call, parentId);
    }
    if (!entries || !entries.size) return null;
    return { source: "antigravity-native", threadId: parentId, tool: call.tool, observedOrder: order,
      receiverThreadIds: [...entries.keys()], agentsStates: Object.fromEntries(entries) };
  }

  let rows = resultRows(update.rawOutput, call.tool, call);
  if (!rows && Array.isArray(update.content)) {
    for (const block of update.content) {
      const content = block?.type === "content" ? block.content : block;
      if (content?.type === "text" && (rows = resultRows(content.text, call.tool, call))) break;
    }
  }
  if (!rows) return null;
  const entries = new Map();
  for (const row of rows.slice(0, 128)) {
    const childId = row?.conversation_id ?? row?.conversationId ?? row?.interaction_id ?? row?.interactionId;
    if (typeof childId !== "string" || !/^[\w.-]{1,200}$/.test(childId) || childId === parentId ||
        FORBIDDEN_IDS.has(childId)) continue;
    const label = row.role || row.name || row.typeName || row.type_name || row.type || (call.tool === "invoke_subagent" ? call.role : null);
    // The model-facing LIST JSON uses SubagentRunState.state. The native
    // ManageSubagentsResult proto instead carries ManagedSubagent.status.
    // SubagentRunState.stateDetail is the provider's tool summary or failure
    // message. Its separate transcript URI is private to the provider.
    const detail = call.tool === "manage_subagents" && typeof row.stateDetail === "string" && row.stateDetail.trim();
    entries.set(childId, { status: mapStatus(row.state ?? row.status),
      ...(detail ? { message: redactString(detail).slice(0, 2000) } : {}),
      ...(typeof label === "string" && label.trim() ? { title: redactString(label.slice(0, 240)).trim().slice(0, 160) } : {}) });
  }
  if (!entries.size) return null;
  return { source: "antigravity-native", threadId: parentId, tool: call.tool, observedOrder: order,
    receiverThreadIds: [...entries.keys()], agentsStates: Object.fromEntries(entries) };
}

module.exports = { observeAntigravityAgents };
