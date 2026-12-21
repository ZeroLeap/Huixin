"use strict";
// Internal serialization/fsync worker. It only prepares its unique staging file;
// ownership, generation fencing and canonical installation stay on the parent.
const { parentPort, workerData } = require("node:worker_threads");
const fs = require("node:fs");
const { stagedJson, stagedBytes, stagedParts } = require("./store-persistence");

const BUF_OPEN_BRACE = Buffer.from("{");
const BUF_CLOSE_BRACE = Buffer.from("}");
const BUF_CLOSE_NL = Buffer.from("}\n");
const BUF_OPEN_BRACKET = Buffer.from("[");
const BUF_CLOSE_BRACKET = Buffer.from("]");
const BUF_COMMA = Buffer.from(",");
const BUF_NULL = Buffer.from("null");
const BUF_MESSAGES_KEY = Buffer.from('"messages":[');
const cachedSessions = new Map();
const cachedBusyMessages = new Map();
const cachedArtifacts = new Map();

function applyCachedMap(cache, keys, changed, parts) {
  if (Array.isArray(changed)) {
    for (let i = 0; i < changed.length; i++) {
      const [k, v] = changed[i];
      const valJson = JSON.stringify(v);
      if (valJson === undefined) cache.delete(k);
      else cache.set(k, Buffer.from(`${JSON.stringify(k)}:${valJson}`, "utf8"));
    }
  }
  const keep = new Set(keys);
  if (cache.size > keep.size) {
    for (const k of cache.keys()) if (!keep.has(k)) cache.delete(k);
  }
  parts.push(BUF_OPEN_BRACE);
  let first = true;
  for (let i = 0; i < keys.length; i++) {
    const buf = cache.get(keys[i]);
    if (!buf) continue;
    if (!first) parts.push(BUF_COMMA);
    first = false;
    parts.push(buf);
  }
  parts.push(BUF_CLOSE_BRACE);
}

function appendBusySessionParts(patch, parts) {
  const k = patch.key;
  let msgMap = cachedBusyMessages.get(k);
  if (!msgMap) {
    msgMap = new Map();
    cachedBusyMessages.set(k, msgMap);
  }
  const inlineByIdx = new Map();
  if (Array.isArray(patch.changedMessages)) {
    for (let i = 0; i < patch.changedMessages.length; i++) {
      const [mIdx, mid, m] = patch.changedMessages[i];
      const mJson = JSON.stringify(m);
      const buf = mJson === undefined ? BUF_NULL : Buffer.from(mJson, "utf8");
      if (typeof mid === "string" && mid) {
        msgMap.set(mid, buf);
      } else {
        inlineByIdx.set(mIdx, buf);
      }
    }
  }
  const messageKeys = Array.isArray(patch.messageKeys) ? patch.messageKeys : [];
  const keepMsgIds = new Set();
  for (let i = 0; i < messageKeys.length; i++) {
    if (typeof messageKeys[i] === "string" && messageKeys[i]) keepMsgIds.add(messageKeys[i]);
  }
  if (msgMap.size > keepMsgIds.size) {
    for (const mid of msgMap.keys()) if (!keepMsgIds.has(mid)) msgMap.delete(mid);
  }
  parts.push(Buffer.from(`${JSON.stringify(k)}:`, "utf8"));
  parts.push(BUF_OPEN_BRACE);
  const keyOrder = Array.isArray(patch.keyOrder) ? patch.keyOrder : [];
  const fields = patch.fields || {};
  let firstProp = true;
  for (let i = 0; i < keyOrder.length; i++) {
    const prop = keyOrder[i];
    if (prop === "messages") {
      if (!firstProp) parts.push(BUF_COMMA);
      firstProp = false;
      parts.push(BUF_MESSAGES_KEY);
      for (let mIdx = 0; mIdx < messageKeys.length; mIdx++) {
        if (mIdx > 0) parts.push(BUF_COMMA);
        const mid = messageKeys[mIdx];
        const buf = mid ? msgMap.get(mid) : inlineByIdx.get(mIdx);
        parts.push(buf || BUF_NULL);
      }
      parts.push(BUF_CLOSE_BRACKET);
    } else if (Object.prototype.hasOwnProperty.call(fields, prop)) {
      const pJson = JSON.stringify(fields[prop]);
      if (pJson === undefined) continue;
      if (!firstProp) parts.push(BUF_COMMA);
      firstProp = false;
      parts.push(Buffer.from(`${JSON.stringify(prop)}:${pJson}`, "utf8"));
    }
  }
  parts.push(BUF_CLOSE_BRACE);
}

function applyCachedSessions(keys, changed, busyPatches, parts) {
  if (Array.isArray(changed)) {
    for (let i = 0; i < changed.length; i++) {
      const [k, v] = changed[i];
      cachedBusyMessages.delete(k);
      const valJson = JSON.stringify(v);
      if (valJson === undefined) cachedSessions.delete(k);
      else cachedSessions.set(k, Buffer.from(`${JSON.stringify(k)}:${valJson}`, "utf8"));
    }
  }
  const busyByKey = new Map();
  if (Array.isArray(busyPatches)) {
    for (let i = 0; i < busyPatches.length; i++) {
      const patch = busyPatches[i];
      if (!patch || typeof patch.key !== "string") continue;
      cachedSessions.delete(patch.key);
      busyByKey.set(patch.key, patch);
    }
  }
  const keep = new Set(keys);
  if (cachedSessions.size > keep.size) {
    for (const k of cachedSessions.keys()) if (!keep.has(k)) cachedSessions.delete(k);
  }
  if (cachedBusyMessages.size > busyByKey.size) {
    for (const k of cachedBusyMessages.keys()) if (!busyByKey.has(k)) cachedBusyMessages.delete(k);
  }
  parts.push(BUF_OPEN_BRACE);
  let first = true;
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    const busyPatch = busyByKey.get(k);
    if (busyPatch) {
      if (!first) parts.push(BUF_COMMA);
      first = false;
      appendBusySessionParts(busyPatch, parts);
      continue;
    }
    const buf = cachedSessions.get(k);
    if (!buf) continue;
    if (!first) parts.push(BUF_COMMA);
    first = false;
    parts.push(buf);
  }
  parts.push(BUF_CLOSE_BRACE);
}

function stageDelta(req) {
  if (req.resetCache === true) {
    cachedSessions.clear();
    cachedBusyMessages.clear();
    cachedArtifacts.clear();
  }
  const parts = [BUF_OPEN_BRACE];
  let first = true;
  const topKeys = req.topKeys || [];
  const topValues = req.topValues || {};
  for (let i = 0; i < topKeys.length; i++) {
    const k = topKeys[i];
    if (k === "sessions" && Array.isArray(req.sessionKeys)) {
      if (!first) parts.push(BUF_COMMA);
      first = false;
      parts.push(Buffer.from(`${JSON.stringify(k)}:`, "utf8"));
      applyCachedSessions(req.sessionKeys, req.changedSessions, req.busySessionPatches, parts);
    } else if (k === "artifacts" && Array.isArray(req.artifactKeys)) {
      if (!first) parts.push(BUF_COMMA);
      first = false;
      parts.push(Buffer.from(`${JSON.stringify(k)}:`, "utf8"));
      applyCachedMap(cachedArtifacts, req.artifactKeys, req.changedArtifacts, parts);
    } else {
      const valJson = JSON.stringify(topValues[k]);
      if (valJson === undefined) continue;
      if (!first) parts.push(BUF_COMMA);
      first = false;
      parts.push(Buffer.from(`${JSON.stringify(k)}:${valJson}`, "utf8"));
    }
  }
  parts.push(BUF_CLOSE_NL);
  return stagedParts(req.file, parts, fs, req.tag);
}

function runStage(req) {
  if (req && req.delta === true) {
    return stageDelta(req);
  }
  if (req && req.bytes instanceof Uint8Array) {
    return stagedBytes(req.file, req.bytes, fs, req.tag);
  }
  return stagedJson(req.file, req.state, fs, req.tag);
}

if (workerData && workerData.persistent) {
  parentPort.on("message", (req) => {
    const id = req && req.id;
    try {
      const temporary = runStage(req);
      parentPort.postMessage({ id, ok: true, temporary });
    } catch (error) {
      parentPort.postMessage({ id, ok: false, code: typeof error.code === "string" ? error.code : "STORE_STAGE_FAILED" });
    }
  });
} else {
  try {
    const temporary = runStage(workerData);
    parentPort.postMessage({ ok: true, temporary });
  } catch (error) {
    parentPort.postMessage({ ok: false, code: typeof error.code === "string" ? error.code : "STORE_STAGE_FAILED" });
  }
}
