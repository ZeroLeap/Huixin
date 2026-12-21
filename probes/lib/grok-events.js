"use strict";

const path = require("path");
const { isBusinessEvent } = require("./business-events");

function rpcParts(event) {
  const method = (event && event.message && event.message.method) || (event && event.method) || null;
  const params = (event && event.message && event.message.params) || (event && event.params) || {};
  return { method, params };
}

function sessionOf(params) {
  return params.sessionId || (params.update && params.update.sessionId) || null;
}

function assembleGrokText(events, scope) {
  const chunks = [];
  let full = null;
  for (const event of events || []) {
    if (!isBusinessEvent(event)) continue;
    const { method, params } = rpcParts(event);
    if (method !== "session/update") continue;
    const sid = sessionOf(params);
    if (scope && scope.sessionId && sid && sid !== scope.sessionId) continue;
    const update = params.update || {};
    if (update.sessionUpdate === "agent_message_chunk" && update.content && update.content.text) {
      chunks.push(update.content.text);
    }
    if (update.sessionUpdate === "agent_message" && update.content && update.content.text) {
      full = update.content.text;
    }
  }
  const fromChunks = chunks.join("");
  if (full && fromChunks) {
    if (full === fromChunks) return fromChunks;
    if (full.startsWith(fromChunks) || fromChunks.startsWith(full)) {
      return full.length >= fromChunks.length ? full : fromChunks;
    }
    return fromChunks;
  }
  return fromChunks || full || "";
}

function hasRealStreaming(events, scope) {
  return (events || []).some((event) => {
    if (!isBusinessEvent(event)) return false;
    const { method, params } = rpcParts(event);
    if (method !== "session/update") return false;
    const sid = sessionOf(params);
    if (scope && scope.sessionId && sid && sid !== scope.sessionId) return false;
    const update = params.update || {};
    return update.sessionUpdate === "agent_message_chunk"
      && update.content
      && typeof update.content.text === "string"
      && update.content.text.length > 0;
  });
}

function hasReadEvidence(events, scope, fileHint) {
  const hint = fileHint ? String(fileHint).replace(/\\/g, "/").toLowerCase() : null;
  return (events || []).some((event) => {
    if (!isBusinessEvent(event)) return false;
    const { method, params } = rpcParts(event);
    const sid = sessionOf(params) || params.sessionId;
    if (scope && scope.sessionId && sid && sid !== scope.sessionId) return false;
    if (method === "fs/read_text_file" || event.method === "fs/read_text_file") {
      const p = params.path || (event.params && event.params.path) || "";
      if (!p) return false;
      if (!hint) return true;
      return path.basename(p).toLowerCase() === path.basename(hint).toLowerCase();
    }
    const update = params.update || {};
    if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
      const blob = JSON.stringify(update).toLowerCase();
      if (!/read/.test(blob) && !/read_file/.test(blob) && !/fs\/read/.test(blob)) return false;
      if (!hint) return true;
      return blob.includes(path.basename(hint).toLowerCase());
    }
    return false;
  });
}

function filterSessionEvents(events, sessionId) {
  return (events || []).filter((event) => {
    const { params } = rpcParts(event);
    const sid = sessionOf(params) || params.sessionId;
    if (!sid) return true;
    return sid === sessionId;
  });
}

module.exports = {
  rpcParts,
  assembleGrokText,
  hasRealStreaming,
  hasReadEvidence,
  filterSessionEvents,
};
