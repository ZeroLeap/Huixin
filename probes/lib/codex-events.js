"use strict";

const { isBusinessEvent } = require("./business-events");

function rpcParts(event) {
  const method = (event && event.message && event.message.method) || (event && event.method) || null;
  const params = (event && event.message && event.message.params) || (event && event.params) || {};
  return { method, params };
}

function matchesScope(params, scope) {
  if (!scope) return true;
  const threadId = params.threadId || (params.turn && params.turn.threadId) || (params.item && params.item.threadId);
  const turnId = params.turnId || (params.turn && params.turn.id);
  if (scope.threadId && threadId && threadId !== scope.threadId) return false;
  if (scope.turnId && turnId && turnId !== scope.turnId) return false;
  if (scope.turnId && !turnId && methodNeedsTurnId(params, scope)) return false;
  return true;
}

function methodNeedsTurnId() {
  return true;
}

function isTurnCompleted(event, scope) {
  if (!isBusinessEvent(event)) return false;
  const { method, params } = rpcParts(event);
  if (method !== "turn/completed") return false;
  const turn = params && params.turn;
  const status = (turn && turn.status) || params.status;
  if (event?.type === "rpc_in" || !status) return false;
  const turnId = (turn && turn.id) || params.turnId;
  const threadId = params.threadId || (turn && turn.threadId);
  if (scope && scope.threadId && threadId && threadId !== scope.threadId) return false;
  if (scope && scope.turnId) {
    if (!turnId || turnId !== scope.turnId) return false;
  }
  return true;
}

function isAgentMessageItem(item) {
  if (!item) return false;
  return item.type === "agentMessage" || item.kind === "agentMessage" || item.type === "agent_message";
}

function itemFullText(item) {
  if (!item) return "";
  if (typeof item.text === "string") return item.text;
  if (item.agentMessage && typeof item.agentMessage.text === "string") return item.agentMessage.text;
  if (typeof item.content === "string") return item.content;
  return "";
}

function deltaText(params) {
  const d = params.delta;
  if (typeof d === "string") return d;
  if (d && typeof d.text === "string") return d.text;
  if (typeof params.text === "string") return params.text;
  return "";
}

function assembleAgentText(events, scope, { separateAsync = false } = {}) {
  const items = new Map();
  const order = [];
  for (const event of events || []) {
    if (!isBusinessEvent(event)) continue;
    const { method, params } = rpcParts(event);
    if (!matchesScope(params, scope)) continue;
    if (method === "item/agentMessage/delta") {
      const id = params.itemId || "_default";
      if (!items.has(id)) {
        items.set(id, { deltas: [], final: null });
        order.push(id);
      }
      items.get(id).deltas.push(deltaText(params));
    }
    const completedItems = method === "item/completed" ? [params.item]
      : method === "turn/completed" && params.turn && Array.isArray(params.turn.items) ? params.turn.items : [];
    for (const item of completedItems.filter(isAgentMessageItem)) {
      const id = item.id || params.itemId || "_default";
      if (!items.has(id)) {
        items.set(id, { deltas: [], final: null });
        order.push(id);
      }
      items.get(id).final = itemFullText(item);
      if (separateAsync && (item.delivery === "async" || item.questions?.length)) items.get(id).asyncMessage = true;
    }
  }
  const parts = [];
  let separateNext = false;
  for (const id of order) {
    const rec = items.get(id);
    const fromDeltas = rec.deltas.join("");
    if (separateAsync && (fromDeltas || rec.final)) {
      if (parts.length && (separateNext || rec.asyncMessage)) parts.push("\n\n");
      separateNext = rec.asyncMessage;
    }
    if (rec.final && fromDeltas) {
      if (rec.final === fromDeltas) parts.push(fromDeltas);
      else if (rec.final.startsWith(fromDeltas) || fromDeltas.startsWith(rec.final)) {
        parts.push(rec.final.length >= fromDeltas.length ? rec.final : fromDeltas);
      } else {
        parts.push(fromDeltas);
      }
    } else {
      if (fromDeltas || rec.final) parts.push(fromDeltas || rec.final);
    }
  }
  return parts.join("");
}

// Public progress needs consistent nested scope as well as the envelope.
// The final-answer contract remains independent of the group routing rules.
function foreignScope(source, scope) {
  return Boolean((source?.threadId && source.threadId !== scope.threadId)
    || (source?.turnId && source.turnId !== scope.turnId));
}

// Display assembly intentionally includes progress. Final deliverables use item
// metadata from the installed app-server schema, never text/JSON heuristics.
function collectAgentMessages(events, scope, publicOnly = false) {
  const records = new Map();
  const window = [];
  let sequence = 0;
  let phaseKnown = false;
  const scoped = (params) => {
    const threadId = params.threadId || (params.turn && params.turn.threadId) || (params.item && params.item.threadId);
    const turnId = params.turnId || (params.turn && params.turn.id);
    return scope && scope.threadId && scope.turnId && threadId === scope.threadId && turnId === scope.turnId;
  };
  const recordItem = (item, completed, fallbackId) => {
    if (!isAgentMessageItem(item)) return;
    if (publicOnly && (item.type !== "agentMessage" || foreignScope(item, scope)
        || (item.id && fallbackId && item.id !== fallbackId))) return;
    const phase = item.phase == null ? null : item.phase;
    if (phase !== null) phaseKnown = true;
    const id = item.id || fallbackId;
    if (!id) return;
    let record = records.get(id);
    if (!record) { record = { id, startedPhase: null, completedPhase: null, completed: false, text: "", order: -1, conflict: false }; records.set(id, record); }
    if (completed) {
      const text = itemFullText(item);
      if (record.completed) {
        // Retransmission does not reorder answers. Contradictory completions
        // cannot silently replace a previously completed item.
        if (record.text !== text || (phase !== null && record.completedPhase !== null && phase !== record.completedPhase)) record.conflict = true;
        if (record.completedPhase === null && phase !== null) record.completedPhase = phase;
      } else {
        record.completed = true; record.text = text; record.completedPhase = phase; record.order = sequence++;
      }
    } else if (phase !== null) {
      if (record.startedPhase !== null && record.startedPhase !== phase && record.completedPhase === null) record.conflict = true;
      record.startedPhase = phase;
    }
  };
  for (const event of events || []) {
    if (!isBusinessEvent(event)) continue;
    const { method, params } = rpcParts(event);
    if (!scoped(params)) continue;
    if (publicOnly && (event.type !== "notification" || (params.threadId || params.turn?.threadId) !== scope.threadId
        || foreignScope(params.turn, scope)
        || (params.turn?.id && params.turn.id !== scope.turnId))) continue;
    if (!publicOnly) window.push(event);
    if (method === "item/started" || method === "item/completed") recordItem(params.item, method === "item/completed", params.itemId);
    if (method === "turn/completed") {
      if (publicOnly && (params.turn?.status || params.status) !== "completed") { records.clear(); break; }
      for (const item of params.turn && params.turn.items || []) {
        recordItem(item, true);
        // Legacy servers may include complete items only in the terminal turn.
        if (!publicOnly) window.push({ method: "item/completed", params: { ...scope, item } });
      }
      break;
    }
  }
  return { records, window, phaseKnown };
}

// Revalidate the full public item after a delayed native outcome. Never use
// the concatenated display text, unfinished deltas, or a replaced item.
function completedCommentary(events, scope) {
  if (!scope?.threadId || !scope.turnId) return [];
  const { records } = collectAgentMessages(events, scope, true);
  return [...records.values()].filter(r => r.completed && !r.conflict
    && (r.completedPhase || r.startedPhase) === "commentary").map(r => ({ id: r.id, text: r.text }));
}

function extractFinalAgentAnswer(events, scope) {
  const { records, window, phaseKnown } = collectAgentMessages(events, scope);
  if (!phaseKnown) return { text: assembleAgentText(window, scope), selection: "legacy_phase_unknown", phaseKnown: false,
    itemIds: [...new Set(window.flatMap(event => {
      const { method, params } = rpcParts(event);
      return method === "item/agentMessage/delta" ? [params.itemId || "_default"]
        : method === "item/completed" && isAgentMessageItem(params.item) ? [params.item.id || params.itemId || "_default"] : [];
    }))], issue: null };
  const finals = [...records.values()].filter(record => record.completed && (record.completedPhase || record.startedPhase) === "final_answer")
    .sort((a, b) => a.order - b.order);
  const selected = finals.at(-1);
  if (!selected || !selected.text.trim()) return { text: "", selection: "missing_final_answer", phaseKnown: true,
    itemIds: [], issue: "CODEX_FINAL_ANSWER_MISSING" };
  if (selected.conflict) return { text: "", selection: "conflicting_final_answer", phaseKnown: true,
    itemIds: [selected.id], issue: "CODEX_FINAL_ANSWER_CONFLICT" };
  return { text: selected.text, selection: "final_answer", phaseKnown: true, itemIds: [selected.id], issue: null };
}

function hasRealStreaming(events, scope) {
  return (events || []).some((event) => {
    if (!isBusinessEvent(event)) return false;
    const { method, params } = rpcParts(event);
    if (method !== "item/agentMessage/delta") return false;
    if (!matchesScope(params, scope)) return false;
    return deltaText(params).length > 0;
  });
}

function turnStatusFrom(event) {
  const { params } = rpcParts(event);
  return (params.turn && params.turn.status) || params.status || null;
}

function findTurnCompleted(events, scope) {
  for (let i = (events || []).length - 1; i >= 0; i -= 1) {
    if (isTurnCompleted(events[i], scope)) {
      const { params } = rpcParts(events[i]);
      return params.turn || params;
    }
  }
  return null;
}

module.exports = {
  rpcParts,
  matchesScope,
  isTurnCompleted,
  assembleAgentText,
  extractFinalAgentAnswer,
  completedCommentary,
  hasRealStreaming,
  turnStatusFrom,
  findTurnCompleted,
};
