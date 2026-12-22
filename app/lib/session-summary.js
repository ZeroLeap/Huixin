"use strict";

const crypto = require("node:crypto");
// Indexed by the live session only until its body has been opened. Never
// expose the storage descriptor on JSON, IPC, or a public session object.
const coldSummaries = new WeakMap();

// Keep directory rows independent of full session serialization. The local
// list may carry native references; the bridge may only carry their digest.
const LOCAL_FIELDS = [
  "id", "title", "project", "projectId", "spaceId", "memberId", "groupTargetMode", "parentSessionId", "workflowId",
  "engine", "sourceConnectionId", "sourceConnectionRevision", "accountConnectionId", "executionMode", "model", "effort",
  "nativeId", "createdAt", "updatedAt", "lastActivityAt", "stopState", "rev", "pinned", "archived", "unread", "busy",
];
const HISTORY_FIELDS = [
  "id", "engine", "nativeId", "project", "sourceRevision", "sourceUpdatedAt", "canResume", "reason", "truncated",
];
const LAST_AGENT_FIELDS = [
  "id", "status", "engine", "model", "confirmedModel", "effort", "confirmedEffort", "createdAt", "startedAt",
  "finishedAt", "durationMs", "executionEnded",
];
const REMOTE_TEXT_FIELDS = [
  ["title", 200], ["engine", 50], ["model", 200], ["projectId", 160], ["status", 50],
  ["parentSessionId", 160], ["workflowId", 160], ["taskStatus", 50], ["workflowStatus", 50], ["createdAt", 50],
  ["updatedAt", 50], ["lastActivityAt", 50], ["executionMode", 40], ["effort", 80],
];
const text = (value, max) => typeof value === "string" ? value.slice(0, max) : "";
const optionalString = value => typeof value === "string" && value ? value : null;
const record = value => value && typeof value === "object" && !Array.isArray(value);

function copyScalars(out, source, fields) {
  for (const key of fields) {
    const value = source[key];
    if (value == null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") out[key] = value;
  }
  return out;
}

function countPending(cards, pending, key, blockingKey, onPending) {
  if (!Array.isArray(cards)) return;
  for (const card of cards) {
    if (card?.status !== "pending") continue;
    pending[key]++;
    if (blockingKey && card.isBlocking !== false) pending[blockingKey]++;
    if (onPending) onPending(card);
  }
}

function remoteSessionSummary(session) {
  const cold = coldSummaries.get(session);
  const messages = !cold && Array.isArray(session.messages) ? session.messages : [];
  const pending = { approvals: 0, inputs: 0, interactions: 0 };
  let firstApproval = Infinity;
  function observeApproval(card) {
    const at = optionalString(card.approvalRequestedAt);
    if (!at || at.length > 40 || !/^\d{4}-\d\d-\d\dT/.test(at)) return;
    const ms = Date.parse(at);
    if (ms < firstApproval) firstApproval = ms;
  }
  let last = cold?.last, lastIndex = cold?.lastIndex ?? -1;
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    if (!message) continue;
    if (message.role === "agent") { last = message; lastIndex = i; }
    countPending(message.approvals, pending, "approvals", null, observeApproval);
    countPending(message.userInputs, pending, "inputs");
    countPending(message.interactionRequests, pending, "interactions");
  }
  // Only generation follows remote/lib/protocol.cjs's 80-message window.
  // The preview and pending counters must still cover the entire history.
  const generation = crypto.createHash("sha256").update(JSON.stringify([
    session.id, session.engine || "", session.model || "", session.nativeIds || {},
    lastIndex >= (cold?.count ?? messages.length) - 80 ? last?.id || null : null,
  ])).digest("hex");
  const preview = cold ? text(cold.preview, 140) : text(last?.text, 16000).replace(/!?(?:\[([^\]]*)\])\([^)]*\)/g, "$1")
    .replace(/<[^>]*>/g, "").replace(/[`*_~#>]/g, "").replace(/\s+/g, " ").trim().slice(0, 140);
  const summary = {id: text(session.id, 160), generation, pending, rev: Number.isSafeInteger(session.rev) && session.rev >= 0 ? session.rev : 0,
    spaceId: optionalString(session.spaceId), memberId: optionalString(session.memberId),
    archived: session.archived === true, pinned: session.pinned === true, busy: session.busy === true,
    runStartedAt: ["running", "streaming", "stopping"].includes(last?.status) ? text(last.startedAt, 50) || null : null,
    approvalRequestedAt: Number.isFinite(firstApproval) ? new Date(firstApproval).toISOString() : null,
    messages: last ? [{id: text(last.id, 160), role: "agent", text: preview, status: text(last.status, 50),
      error: Boolean(last.error), engine: text(last.engine, 50), createdAt: text(last.createdAt, 50)}] : []};
  for (const [key, max] of REMOTE_TEXT_FIELDS) {
    if (typeof session[key] === "string") summary[key] = text(session[key], max);
  }
  if (typeof session.project === "string") summary.project = text(session.project, 4096);
  else if (record(session.project)) summary.project = { id: text(session.project.id, 160), label: text(session.project.label, 200) };
  return summary;
}

function lightSession(session) {
  return { id: optionalString(session.id), light: true, rev: Number.isSafeInteger(session.rev) ? session.rev : null,
    updatedAt: optionalString(session.updatedAt), parentSessionId: optionalString(session.parentSessionId) };
}

function compactNativeHistoryMeta(history) {
  if (!record(history)) return null;
  const out = copyScalars({}, history, HISTORY_FIELDS);
  const coverage = history.coverage;
  if (record(coverage)) {
    out.coverage = {};
    if (typeof coverage.history === "string") out.coverage.history = coverage.history;
    if (typeof coverage.truncated === "boolean") out.coverage.truncated = coverage.truncated;
  }
  return Object.keys(out).length ? out : null;
}

function localSessionSummary(session) {
  const summary = { _summary: true, messages: [] };
  if (typeof session.groupParentMemberId === "string") summary.groupParentMemberId = session.groupParentMemberId;
  const parent = optionalString(session.parentSessionId);
  if (parent && session.panelSideChatOf === parent) summary.panelSideChatOf = parent;
  if (parent && session.groupLane?.parentSessionId === parent) {
    summary.groupLane = copyScalars({ parentSessionId: parent }, session.groupLane, ["memberId"]);
  }
  if (Number.isInteger(session.stepIndex)) summary.stepIndex = session.stepIndex;
  copyScalars(summary, session, LOCAL_FIELDS);
  if (record(session.nativeIds)) {
    const ids = {};
    for (const [key, value] of Object.entries(session.nativeIds)) {
      if (typeof value === "string" && value) ids[key] = value;
    }
    if (Object.keys(ids).length) summary.nativeIds = ids;
  }
  if (record(session.memberModels)) {
    const models = {};
    for (const [mid, entry] of Object.entries(session.memberModels)) {
      if (mid === "__proto__" || !record(entry)) continue;
      const item = {};
      if ("model" in entry) item.model = optionalString(entry.model);
      if ("effort" in entry) item.effort = optionalString(entry.effort);
      if ("sourceConnectionId" in entry) item.sourceConnectionId = optionalString(entry.sourceConnectionId);
      if (Number.isSafeInteger(entry.sourceConnectionRevision)) item.sourceConnectionRevision = entry.sourceConnectionRevision;
      if (Object.keys(item).length) models[mid] = item;
    }
    if (Object.keys(models).length) summary.memberModels = models;
  }
  if (record(session.groupLanes)) {
    const lanes = {};
    for (const [mid, lid] of Object.entries(session.groupLanes)) {
      if (mid !== "__proto__" && typeof lid === "string" && lid) lanes[mid] = lid;
    }
    if (Object.keys(lanes).length) summary.groupLanes = lanes;
  }
  const nativeHistory = compactNativeHistoryMeta(session.nativeHistory);
  if (session.relocatedHistories?.length) summary.hasRelocatedHistory = true;
  if (nativeHistory) summary.nativeHistory = nativeHistory;
  if (record(session.nativeHistories)) {
    const histories = {};
    for (const [key, value] of Object.entries(session.nativeHistories)) {
      const meta = compactNativeHistoryMeta(value);
      if (meta && key !== "__proto__") histories[key] = meta;
    }
    if (Object.keys(histories).length) summary.nativeHistories = histories;
  }

  const cold = coldSummaries.get(session);
  const messages = !cold && Array.isArray(session.messages) ? session.messages : [];
  summary._messageCount = cold?.count ?? messages.length;
  summary._hasDraft = typeof session.draft === "string" && !!session.draft.trim();
  const pending = { approvals: 0, inputs: 0, blockingInputs: 0, interactions: 0, blockingInteractions: 0 };
  summary._pending = pending;
  // A forward pass preserves first participation without deleting and
  // reinserting every returning member. Read metadata only for the last agent.
  let members = cold?.members, last = cold?.last;
  for (const message of messages) {
    if (!message || typeof message !== "object") continue;
    if (message.role === "agent") {
      last = message;
      if (optionalString(message.memberId)) (members ??= new Set()).add(message.memberId);
    }
    if (message.status !== "streaming" && message.status !== "stopping") continue;
    countPending(message.approvals, pending, "approvals");
    countPending(message.userInputs, pending, "inputs", "blockingInputs");
    countPending(message.interactionRequests, pending, "interactions", "blockingInteractions");
  }
  if (last) summary._lastAgent = copyScalars({ role: "agent", text: "", error: !!last.error }, last, LAST_AGENT_FIELDS);
  if (members) summary._memberIds = Array.from(members);
  return summary;
}

// Only settled sessions can be split, so all pending counters are zero.
// Keep the allowlists above authoritative even when reading from disk.
function coldSummary(session) {
  const local = localSessionSummary(session);
  const remote = remoteSessionSummary(session);
  return { count: local._messageCount, last: local._lastAgent, members: local._memberIds,
    lastIndex: session.messages.findLastIndex(m => m?.role === "agent"), preview: remote.messages[0]?.text };
}

module.exports = { remoteSessionSummary, lightSession, localSessionSummary, coldSummaries, coldSummary };
