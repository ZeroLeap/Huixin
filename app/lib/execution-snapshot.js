"use strict";

const { isDeepStrictEqual } = require("node:util");

// Only the snapshot uses references. Public sessions and live lane mirrors
// always have independent arrays, including immediately after recovery.
function laneResolver(sessions) {
  const indexes = new Map();
  return (parent, reply) => {
    const id = reply.laneSessionId;
    const lane = id && Object.hasOwn(sessions, id) && sessions[id];
    const member = lane?.groupLane?.memberId;
    if (!member || !reply.laneMessageId || lane.id !== id || lane === parent ||
        lane.groupLane.parentSessionId !== parent.id || lane.parentSessionId !== parent.id ||
        parent.groupLanes?.[member] !== id || parent.spaceId !== lane.spaceId || parent.project !== lane.project ||
        (reply.memberId && reply.memberId !== member) || !Array.isArray(lane.messages)) return null;
    if (!indexes.has(lane)) indexes.set(lane, uniqueById(lane.messages));
    const source = indexes.get(lane).get(reply.laneMessageId);
    if (source?.role !== "agent" || source.laneSessionId || source.status !== reply.status ||
        (source.memberId && source.memberId !== member) || source.taskId !== reply.taskId) return null;
    return source;
  };
}

function uniqueById(rows) {
  const byId = new Map();
  for (const row of rows) {
    if (typeof row?.id === "string" && row.id) byId.set(row.id, byId.has(row.id) ? null : row);
  }
  return byId;
}

// v1 has a fixed set of defaults. Keep all engine-specific fields and any
// disagreements (e.g. a tool's "done" vs an item's "completed") verbatim.
function toolDefaults(item) {
  return { id: item.id, kind: item.kind || item.type, summary: item.summary || item.title || "",
    detail: item.detail || item.command || "", status: item.status };
}

function packTools(tools, items) {
  if (!Array.isArray(tools) || !tools.length || tools.some(Array.isArray)) return null;
  const byId = uniqueById(items);
  let packed = false;
  const rows = tools.map(tool => {
    const item = byId.get(tool?.id);
    if (!item) return tool;
    const defaults = toolDefaults(item);
    if (!Object.keys(defaults).every(key => typeof tool[key] === "string")) return tool;
    const changes = { ...tool };
    for (const key of Object.keys(defaults)) if (defaults[key] === tool[key]) delete changes[key];
    packed = true;
    return [item.id, changes];
  });
  return packed ? rows : null;
}

function projectReply(msg, source) {
  const items = msg.execution.items;
  let view;
  if (source && isDeepStrictEqual(items, source.execution?.items)) {
    view = { ...msg, execution: { ...msg.execution }, _laneItemsV1: true };
    delete view.execution.items;
    if (Array.isArray(msg.tools) && isDeepStrictEqual(msg.tools, source.tools)) {
      delete view.tools;
      view._laneToolsV1 = true;
      return view;
    }
  }
  const rows = packTools(msg.tools, items);
  if (rows) {
    view ||= { ...msg };
    view._toolRowsV1 = rows;
    delete view.tools;
  }
  return view || msg;
}

function createExecutionSnapshot() {
  // Preserve identity for the existing incremental serializers, but recompute
  // references on every write: a lane can disappear without a new parent rev.
  const views = new WeakMap();
  function reuse(original, next) {
    const prior = views.get(original);
    if (prior && isDeepStrictEqual(prior, next)) return prior;
    views.set(original, next);
    return next;
  }
  return state => {
    const resolve = laneResolver(state.sessions);
    const sessions = { ...state.sessions };
    for (const [key, session] of Object.entries(sessions)) {
      if (!Array.isArray(session?.messages)) continue;
      let messages;
      for (const [i, msg] of session.messages.entries()) {
        if (msg?.role !== "agent" || !Array.isArray(msg.execution?.items) || !msg.execution.items.length) continue;
        // Folding equal data is reversible even for a running turn. Lossy
        // clipping remains limited to settled display fields in store.js.
        const projected = projectReply(msg, msg.laneSessionId && resolve(session, msg));
        if (projected === msg) { views.delete(msg); continue; }
        messages ||= session.messages.slice();
        messages[i] = reuse(msg, projected);
      }
      if (messages) sessions[key] = reuse(session, { ...session, messages });
      else views.delete(session);
    }
    return { ...state, sessions };
  };
}

function restoreExecutionSnapshots(sessions) {
  const resolve = laneResolver(sessions);
  const mirrors = [];
  const invalid = () => { throw new SyntaxError("执行记录引用不完整"); };
  function restoreTools(msg) {
    if (!Object.hasOwn(msg, "_toolRowsV1")) return;
    if (!Array.isArray(msg._toolRowsV1) || !Array.isArray(msg.execution?.items) || msg.tools != null) invalid();
    const byId = uniqueById(msg.execution.items);
    msg.tools = msg._toolRowsV1.map(row => {
      if (!Array.isArray(row)) return row;
      const item = byId.get(row[0]);
      if (!item || row.length !== 2 || !row[1] || typeof row[1] !== "object" || Array.isArray(row[1])) invalid();
      return { ...toolDefaults(item), ...row[1] };
    });
    delete msg._toolRowsV1;
  }
  for (const session of Object.values(sessions)) {
    if (!Array.isArray(session?.messages)) continue;
    for (const msg of session.messages) {
      if (msg?.role !== "agent") continue;
      if (msg._laneItemsV1 || msg._laneToolsV1) mirrors.push([session, msg]);
      else restoreTools(msg);
    }
  }
  for (const [parent, msg] of mirrors) {
    const source = resolve(parent, msg);
    if (!msg._laneItemsV1 || !msg.execution || msg.execution.items != null || !Array.isArray(source?.execution?.items)) invalid();
    msg.execution.items = structuredClone(source.execution.items);
    delete msg._laneItemsV1;
    if (msg._laneToolsV1) {
      if (!Array.isArray(source.tools) || msg.tools != null) invalid();
      msg.tools = structuredClone(source.tools);
      delete msg._laneToolsV1;
    }
    restoreTools(msg);
  }
}

module.exports = { createExecutionSnapshot, restoreExecutionSnapshots };
