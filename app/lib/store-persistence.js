"use strict";
const fs = require("node:fs"), path = require("node:path");
const WINDOWS_TRANSIENT_FS_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const WINDOWS_FS_RETRY_DELAYS_MS = [15, 30, 60, 90, 120, 150];
const WINDOWS_UNLINK_RETRY_DELAYS_MS = [15, 30, 60, 120];
const SLEEP_VIEW = typeof SharedArrayBuffer === "function" && typeof Atomics === "object" && typeof Atomics.wait === "function"
  ? new Int32Array(new SharedArrayBuffer(4))
  : null;
function sleepSync(ms) {
  if (!(ms > 0)) return;
  if (SLEEP_VIEW) { Atomics.wait(SLEEP_VIEW, 0, 0, ms); return; }
  const until = Date.now() + ms;
  while (Date.now() < until) { /* fallback */ }
}
// On Windows, AV/search indexers transiently hold handles to recently written
// or replaced snapshot files without FILE_SHARE_DELETE, raising EPERM/EBUSY/EACCES
// on open/rename/unlink. Retry briefly before failing closed; never fall back to
// an in-place truncating copy.
function retryTransientFsSync(operation, options) {
  const opts = options || {};
  const platform = opts.platform || process.platform;
  const delays = platform === "win32"
    ? (Array.isArray(opts.delaysMs) ? opts.delaysMs : WINDOWS_FS_RETRY_DELAYS_MS)
    : [];
  let attempt = 0;
  while (true) {
    try { return operation(); }
    catch (error) {
      if (!error || !WINDOWS_TRANSIENT_FS_CODES.has(error.code) || attempt >= delays.length) throw error;
      sleepSync(delays[attempt++]);
    }
  }
}
function unlinkWithRetry(file, io = fs, options) {
  return retryTransientFsSync(() => {
    try { io.unlinkSync(file); }
    catch (error) { if (!error || error.code !== "ENOENT") throw error; }
  }, { delaysMs: WINDOWS_UNLINK_RETRY_DELAYS_MS, ...(options || {}) });
}
// A failed rename is a storage failure. Never fall back to an in-place copy
// that can truncate the last complete destination when a disk fills up.
function stagedJson(file, state, io, tag) {
  const temporary = `${file}.tmp-${tag}`;
  try {
    const json = String(JSON.stringify(state));
    const fd = retryTransientFsSync(() => io.openSync(temporary, "w", 0o600));
    try {
      // Appending the newline to a large UTF-16 string makes V8 flatten a
      // second copy of the entire snapshot before writing it.
      io.writeFileSync(fd, json, "utf8");
      if (io.writeSync(fd, "\n") !== 1) throw Object.assign(new Error("Incomplete snapshot newline"), { code: "EIO" });
      io.fsyncSync(fd);
    } finally { io.closeSync(fd); }
    return temporary;
  } catch (error) { cleanup(temporary, io, error); throw error; }
}
function cleanup(file, io, error) {
  try { unlinkWithRetry(file, io); } catch (failure) { if (failure.code !== "ENOENT") error.cleanupCode = failure.code; }
}
function atomicJson(file, state, io = fs, tag = `${process.pid}`) {
  let temporary;
  try { temporary = stagedJson(file, state, io, tag); retryTransientFsSync(() => io.renameSync(temporary, file)); }
  catch (error) { if (temporary) cleanup(temporary, io, error); throw error; }
}
function saveSnapshot(dataDir, state, mainIsGood, io = fs, tag = `${process.pid}`) {
  const file = path.join(dataDir, "state.json");
  let temporary;
  try {
    temporary = stagedJson(file, state, io, tag);
    commitSnapshot(file, temporary, mainIsGood, io);
  } catch (error) { if (temporary) cleanup(temporary, io, error); throw error; }
}
function saveSnapshotParts(dataDir, parts, mainIsGood, io = fs, tag = `${process.pid}`) {
  const file = path.join(dataDir, "state.json");
  let temporary;
  try {
    temporary = stagedParts(file, parts, io, tag);
    commitSnapshot(file, temporary, mainIsGood, io);
  } catch (error) { if (temporary) cleanup(temporary, io, error); throw error; }
}
// Only the owner thread installs a prepared snapshot. Workers never rename the
// canonical state or its recovery backup, so a synchronous control save can
// invalidate an old preparation without waiting for large serialization/fsync.
function commitSnapshot(file, temporary, mainIsGood, io = fs) {
  const backup = file + ".last-good";
  if (mainIsGood !== "rejected" && retryTransientFsSync(() => io.statSync(file, { throwIfNoEntry: false }))) {
    let valid = mainIsGood === true;
    if (!valid) {
      try {
        const parsed = JSON.parse(retryTransientFsSync(() => io.readFileSync(file, "utf8")));
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) valid = true;
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
      }
    }
    if (valid) retryTransientFsSync(() => io.renameSync(file, backup));
  }
  retryTransientFsSync(() => io.renameSync(temporary, file));
}
function stagedBytes(file, bytes, io, tag) {
  const temporary = `${file}.tmp-${tag}`;
  try {
    const fd = retryTransientFsSync(() => io.openSync(temporary, "w", 0o600));
    try {
      io.writeFileSync(fd, bytes);
      io.fsyncSync(fd);
    } finally { io.closeSync(fd); }
    return temporary;
  } catch (error) { cleanup(temporary, io, error); throw error; }
}
const WRITEV_BATCH_MAX = 512;
const WINDOWS_BATCH_BYTES = 1024 * 1024;
function writePartsSync(fd, parts, io) {
  // Windows writes each vector separately. Pack adjacent small JSON fragments
  // without copying a large session or allocating a second full snapshot.
  const pack = process.platform === "win32";
  let idx = 0;
  while (idx < parts.length) {
    const batch = [];
    let batchBytes = 0;
    while (idx < parts.length && batch.length < WRITEV_BATCH_MAX) {
      const buf = parts[idx];
      if (pack && batchBytes && batchBytes + (buf?.length || 0) > WINDOWS_BATCH_BYTES) break;
      idx++;
      if (!buf || !buf.length) continue;
      batch.push(buf);
      batchBytes += buf.length;
    }
    if (!batch.length) continue;
    let remaining = pack && batch.length > 1 ? [Buffer.concat(batch, batchBytes)] : batch;
    let remainingBytes = batchBytes;
    while (remainingBytes > 0) {
      const written = io.writevSync(fd, remaining);
      if (!(written > 0)) throw Object.assign(new Error("Incomplete snapshot writev"), { code: "EIO" });
      remainingBytes -= written;
      if (remainingBytes <= 0) break;
      let skip = written;
      let bIdx = 0;
      while (bIdx < remaining.length && skip >= remaining[bIdx].length) {
        skip -= remaining[bIdx].length;
        bIdx++;
      }
      if (bIdx >= remaining.length) break;
      remaining = skip > 0
        ? [remaining[bIdx].subarray(skip), ...remaining.slice(bIdx + 1)]
        : remaining.slice(bIdx);
    }
  }
}
function stagedParts(file, parts, io, tag) {
  if (io !== fs || typeof io.writevSync !== "function") {
    return stagedBytes(file, Buffer.concat(parts), io, tag);
  }
  const temporary = `${file}.tmp-${tag}`;
  try {
    const fd = retryTransientFsSync(() => io.openSync(temporary, "w", 0o600));
    try {
      writePartsSync(fd, parts, io);
      io.fsyncSync(fd);
    } finally { io.closeSync(fd); }
    return temporary;
  } catch (error) { cleanup(temporary, io, error); throw error; }
}
const BUF_OPEN_BRACE = Buffer.from("{");
const BUF_CLOSE_BRACE = Buffer.from("}");
const BUF_CLOSE_NL = Buffer.from("}\n");
const BUF_OPEN_BRACKET = Buffer.from("[");
const BUF_CLOSE_BRACKET = Buffer.from("]");
const BUF_COMMA = Buffer.from(",");
const BUF_COLON = Buffer.from(":");
const BUF_NULL = Buffer.from("null");
const COMPACT_REV = Symbol.for("mh.compactRev");
const ENDED_MSG_STATUS = new Set(["completed", "failed", "interrupted", "cancelled", "stopped", "done"]);

function listStatusSig(list) {
  if (!Array.isArray(list) || !list.length) return "";
  let out = String(list.length);
  for (let i = 0; i < list.length; i++) {
    const x = list[i];
    if (x && typeof x === "object") out += `,${x.id || ""}:${x.status || ""}:${x.action || ""}:${x.scope || ""}`;
  }
  return out;
}

function messageCacheSig(m) {
  if (!m || typeof m !== "object" || Array.isArray(m)) return null;
  // A second member's steer ACK changes only a nested receipt on the same
  // user message. Do not replay a cached version missing that reply boundary.
  if (m.groupSteerDeliveries) return null;
  if (typeof m.id !== "string" || !m.id) return null;
  if (m.role !== "user" && !ENDED_MSG_STATUS.has(m.status)) return null;
  const ex = m.execution && typeof m.execution === "object" ? m.execution : null;
  const ac = m.artifactCapture && typeof m.artifactCapture === "object" ? m.artifactCapture : null;
  return [
    m.id,
    m.role || "",
    m.status || "",
    m[COMPACT_REV] || 0,
    Object.keys(m).length,
    m.finishedAt || "",
    m.updatedAt || "",
    m.editedAt || "",
    m.revertedAt || "",
    typeof m.text === "string" ? m.text.length : -1,
    typeof m.finalText === "string" ? m.finalText.length : -1,
    m.error || "",
    m.errorCode || "",
    m.deliveryState || "",
    m.deliveryError || "",
    m.processOpen ? 1 : 0,
    m.showThoughts === false ? 0 : 1,
    Array.isArray(m.artifacts) ? m.artifacts.join(",") : "",
    ac ? `${ac.error || ""}:${ac.baselineStatus || ""}:${ac.truncated ? 1 : 0}:${Array.isArray(ac.ids) ? ac.ids.length : 0}` : "",
    listStatusSig(m.approvals),
    listStatusSig(m.userInputs),
    listStatusSig(m.interactionRequests),
    m.usage && typeof m.usage === "object" ? (m.usage.totalTokens || 0) : "",
    ex ? `${Array.isArray(ex.items) ? ex.items.length : 0}:${Array.isArray(ex.activity) ? ex.activity.length : 0}:${Array.isArray(ex.thoughts) ? ex.thoughts.length : 0}:${typeof ex.turnDiff === "string" ? ex.turnDiff.length : 0}` : "",
    Array.isArray(m.tools) ? m.tools.length : 0,
  ].join("\0");
}

function sessionCacheSig(s) {
  if (!s || typeof s !== "object" || s.busy) return null;
  if (typeof s.rev !== "number" || s.rev <= 0) return null;
  const msgs = Array.isArray(s.messages) ? s.messages : null;
  const last = msgs && msgs.length ? msgs[msgs.length - 1] : null;
  if (last && (last.status === "streaming" || last.status === "stopping")) return null;
  const draftAttSig = Array.isArray(s.draftAttachments) && s.draftAttachments.length
    ? s.draftAttachments.map((a) => (a && typeof a === "object" ? `${a.id || ""}:${a.name || ""}` : "")).join(",")
    : "";
  const planSig = s.managedPlan && typeof s.managedPlan === "object"
    ? `${s.managedPlan.updatedAt || ""}:${Array.isArray(s.managedPlan.steps) ? s.managedPlan.steps.length : 0}`
    : "";
  const groupSig = s.groupChat && typeof s.groupChat === "object"
    ? `${s.groupChat.status || ""}:${s.groupChat.roundId || ""}:${s.groupChat.updatedAt || ""}`
    : "";
  const lanesSig = s.groupLanes && typeof s.groupLanes === "object"
    ? Object.keys(s.groupLanes).map((k) => `${k}=${s.groupLanes[k] || ""}`).join(",")
    : "";
  const nativeHistSig = s.nativeHistories && typeof s.nativeHistories === "object"
    ? Object.keys(s.nativeHistories).map((e) => {
      const h = s.nativeHistories[e];
      return `${e}:${h && h.id || ""}:${h && h.sourceRevision || ""}:${h && h.canResume}`;
    }).join(",")
    : "";
  const nativeIdsSig = s.nativeIds && typeof s.nativeIds === "object"
    ? Object.keys(s.nativeIds).map((e) => `${e}=${s.nativeIds[e] || ""}`).join(",")
    : "";
  const steerSig = s.steerDeliveries && typeof s.steerDeliveries === "object"
    ? Object.keys(s.steerDeliveries).map((k) => `${k}:${s.steerDeliveries[k]?.state || ""}`).join(",")
    : "";
  const lastSig = last
    ? [
      last.id || "",
      last.status || "",
      last[COMPACT_REV] || 0,
      last.finishedAt || "",
      last.processOpen ? 1 : 0,
      Array.isArray(last.artifacts) ? last.artifacts.join(",") : "",
      last.artifactCapture ? `${last.artifactCapture.error || ""}:${last.artifactCapture.baselineStatus || ""}:${last.artifactCapture.truncated ? 1 : 0}` : "",
      last.deliveryError || "",
      last.deliveryState || "",
      listStatusSig(last.approvals),
      listStatusSig(last.userInputs),
      listStatusSig(last.interactionRequests),
      typeof last.text === "string" ? last.text.length : 0,
    ].join(":")
    : "";
  return [
    s.rev,
    Object.keys(s).length,
    s.updatedAt || "",
    s.lastActivityAt || "",
    s.deletedAt || "",
    s.draft || "",
    s.unread ? 1 : 0,
    s.scrollTop ?? "",
    s.pinned ? 1 : 0,
    s.archived ? 1 : 0,
    s.title || "",
    s.engine || "",
    s.project || "",
    s.model || "",
    s.effort || "",
    s.executionMode || "",
    s.sourceConnectionId || "",
    s.accountConnectionId || "",
    s.sourceConnectionRevision || 0,
    s.permissionRevision || 0,
    s.bindingSwitchSeq || 0,
    s.nativeId || "",
    nativeIdsSig,
    s.nativeHistory ? `${s.nativeHistory.id || ""}:${s.nativeHistory.sourceRevision || ""}:${s.nativeHistory.canResume}` : "",
    nativeHistSig,
    s.stopState || "",
    s.stopError || "",
    s.unverifiedRestartRecovery ? 1 : 0,
    s.spaceId || "",
    s.memberId || "",
    lanesSig,
    steerSig,
    planSig,
    groupSig,
    draftAttSig,
    Array.isArray(s.enabledSkills) ? s.enabledSkills.join(",") : "",
    Array.isArray(s.enabledMcpServers) ? s.enabledMcpServers.join(",") : "",
    msgs ? msgs.length : 0,
    lastSig,
  ].join("\0");
}

function artifactCacheSig(a) {
  if (!a || typeof a !== "object") return null;
  return [
    Object.keys(a).length,
    a.id || "",
    a.sessionId || "",
    a.messageId || "",
    a.rel || "",
    a.relPath || "",
    a.revertedAt || "",
    a.deletedAt || "",
    a.status || "",
    a.updatedAt || "",
    a.createdAt || "",
    a.action || "",
    a.hasContent ? 1 : 0,
    a.truncated ? 1 : 0,
    a.revertable ? 1 : 0,
    a.revertNote || "",
    a.bytes || 0,
    a.sha256 || "",
    a.diffBlob ? 1 : 0,
    a.diffSha256 || "",
    typeof a.diff === "string" ? a.diff.length : 0,
  ].join("\0");
}

function createIncrementalStateSerializer() {
  const sessionCache = new Map();
  const busyMessageCache = new Map();
  const artifactCache = new Map();
  function encodeBusySession(k, s, parts) {
    let msgMap = busyMessageCache.get(k);
    if (!msgMap) {
      msgMap = new Map();
      busyMessageCache.set(k, msgMap);
    }
    parts.push(Buffer.from(`${JSON.stringify(k)}:`, "utf8"));
    parts.push(BUF_OPEN_BRACE);
    const sKeys = Object.keys(s);
    let firstProp = true;
    for (let i = 0; i < sKeys.length; i++) {
      const prop = sKeys[i];
      const pv = s[prop];
      if (pv === undefined) continue;
      if (prop === "messages" && Array.isArray(pv)) {
        if (!firstProp) parts.push(BUF_COMMA);
        firstProp = false;
        parts.push(Buffer.from('"messages":[', "utf8"));
        const seenMsgIds = new Set();
        for (let mIdx = 0; mIdx < pv.length; mIdx++) {
          if (mIdx > 0) parts.push(BUF_COMMA);
          const m = pv[mIdx];
          const msig = messageCacheSig(m);
          if (msig !== null) {
            const mid = m.id;
            seenMsgIds.add(mid);
            let mEntry = msgMap.get(mid);
            if (!mEntry || mEntry.ref !== m || mEntry.sig !== msig || mEntry.text !== m.text || mEntry.finalText !== m.finalText) {
              const mJson = JSON.stringify(m);
              if (mJson === undefined) {
                parts.push(BUF_NULL);
                msgMap.delete(mid);
                continue;
              }
              mEntry = { ref: m, sig: msig, text: m.text, finalText: m.finalText, buf: Buffer.from(mJson, "utf8") };
              msgMap.set(mid, mEntry);
            }
            parts.push(mEntry.buf);
          } else {
            if (m && typeof m === "object" && typeof m.id === "string" && m.id) msgMap.delete(m.id);
            const mJson = JSON.stringify(m);
            parts.push(mJson === undefined ? BUF_NULL : Buffer.from(mJson, "utf8"));
          }
        }
        if (msgMap.size > seenMsgIds.size) {
          for (const mid of msgMap.keys()) if (!seenMsgIds.has(mid)) msgMap.delete(mid);
        }
        parts.push(BUF_CLOSE_BRACKET);
      } else {
        const pJson = JSON.stringify(pv);
        if (pJson === undefined) continue;
        if (!firstProp) parts.push(BUF_COMMA);
        firstProp = false;
        parts.push(Buffer.from(`${JSON.stringify(prop)}:${pJson}`, "utf8"));
      }
    }
    parts.push(BUF_CLOSE_BRACE);
  }
  function encodeCachedSessions(obj, parts) {
    parts.push(BUF_OPEN_BRACE);
    const seen = new Set();
    const seenBusy = new Set();
    let first = true;
    const keys = Object.keys(obj);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      const v = obj[k];
      if (v === undefined) continue;
      seen.add(k);
      if (v && typeof v === "object" && !Array.isArray(v) && v.busy && Array.isArray(v.messages) && v.messages.length > 0) {
        seenBusy.add(k);
        sessionCache.delete(k);
        if (!first) parts.push(BUF_COMMA);
        first = false;
        encodeBusySession(k, v, parts);
        continue;
      }
      const sig = sessionCacheSig(v);
      let entry = sig !== null ? sessionCache.get(k) : null;
      if (!entry || entry.ref !== v || entry.sig !== sig) {
        const valJson = JSON.stringify(v);
        if (valJson === undefined) continue;
        const buf = Buffer.from(`${JSON.stringify(k)}:${valJson}`, "utf8");
        if (!first) parts.push(BUF_COMMA);
        first = false;
        if (sig !== null) {
          entry = { ref: v, sig, buf };
          sessionCache.set(k, entry);
        } else {
          sessionCache.delete(k);
        }
        parts.push(buf);
        continue;
      }
      if (!first) parts.push(BUF_COMMA);
      first = false;
      parts.push(entry.buf);
    }
    if (sessionCache.size > seen.size) {
      for (const k of sessionCache.keys()) if (!seen.has(k)) sessionCache.delete(k);
    }
    if (busyMessageCache.size > seenBusy.size) {
      for (const k of busyMessageCache.keys()) if (!seenBusy.has(k)) busyMessageCache.delete(k);
    }
    parts.push(BUF_CLOSE_BRACE);
  }
  function encodeCachedMap(obj, cache, sigOf, parts) {
    parts.push(BUF_OPEN_BRACE);
    const seen = new Set();
    let first = true;
    const keys = Object.keys(obj);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      const v = obj[k];
      if (v === undefined) continue;
      seen.add(k);
      const sig = sigOf(v);
      let entry = sig !== null ? cache.get(k) : null;
      if (!entry || entry.ref !== v || entry.sig !== sig) {
        const valJson = JSON.stringify(v);
        if (valJson === undefined) continue;
        const buf = Buffer.from(`${JSON.stringify(k)}:${valJson}`, "utf8");
        if (!first) parts.push(BUF_COMMA);
        first = false;
        if (sig !== null) {
          entry = { ref: v, sig, buf };
          cache.set(k, entry);
        } else {
          cache.delete(k);
        }
        parts.push(buf);
        continue;
      }
      if (!first) parts.push(BUF_COMMA);
      first = false;
      parts.push(entry.buf);
    }
    if (cache.size > seen.size) {
      for (const k of cache.keys()) if (!seen.has(k)) cache.delete(k);
    }
    parts.push(BUF_CLOSE_BRACE);
  }
  function serializeToParts(state) {
    if (!state || typeof state !== "object" || Array.isArray(state)) {
      return [Buffer.from(`${String(JSON.stringify(state))}\n`, "utf8")];
    }
    const parts = [BUF_OPEN_BRACE];
    let first = true;
    const keys = Object.keys(state);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      const v = state[k];
      if (v === undefined) continue;
      if (k === "sessions" && v && typeof v === "object" && !Array.isArray(v)) {
        if (!first) parts.push(BUF_COMMA);
        first = false;
        parts.push(Buffer.from(`${JSON.stringify(k)}:`, "utf8"));
        encodeCachedSessions(v, parts);
      } else if (k === "artifacts" && v && typeof v === "object" && !Array.isArray(v)) {
        if (!first) parts.push(BUF_COMMA);
        first = false;
        parts.push(Buffer.from(`${JSON.stringify(k)}:`, "utf8"));
        encodeCachedMap(v, artifactCache, artifactCacheSig, parts);
      } else {
        const valJson = JSON.stringify(v);
        if (valJson === undefined) continue;
        if (!first) parts.push(BUF_COMMA);
        first = false;
        parts.push(Buffer.from(`${JSON.stringify(k)}:${valJson}`, "utf8"));
      }
    }
    parts.push(BUF_CLOSE_NL);
    return parts;
  }
  return {
    serializeToParts,
    serializeToTransferableBytes(state) {
      const parts = serializeToParts(state);
      let total = 0;
      for (let i = 0; i < parts.length; i++) total += parts[i].length;
      const ab = new ArrayBuffer(total);
      const target = Buffer.from(ab);
      let offset = 0;
      for (let i = 0; i < parts.length; i++) {
        const p = parts[i];
        p.copy(target, offset);
        offset += p.length;
      }
      return new Uint8Array(ab);
    },
    clear() {
      sessionCache.clear();
      busyMessageCache.clear();
      artifactCache.clear();
    },
  };
}

function createWorkerSnapshotStager(options) {
  const opts = options || {};
  const useDelta = Boolean(opts.incrementalCache);
  const sentSessions = new Map();
  const sentBusyMessages = new Map();
  const sentArtifacts = new Map();
  let worker = null;
  let closed = false;
  let nextReqId = 0;
  let inflight = null;
  let needsWorkerReset = false;

  function clearDeltaState() {
    sentSessions.clear();
    sentBusyMessages.clear();
    sentArtifacts.clear();
    needsWorkerReset = true;
  }

  function dropWorker(err) {
    const w = worker;
    worker = null;
    clearDeltaState();
    if (inflight) {
      const cur = inflight;
      inflight = null;
      cur.reject(err || Object.assign(new Error("Snapshot staging failed"), { code: "STORE_STAGE_WORKER_FAILED" }));
    }
    if (w) {
      try { w.removeAllListeners(); } catch (_) {}
      try { w.terminate().catch(() => {}); } catch (_) {}
    }
  }

  function ensureWorker() {
    if (worker) return worker;
    const { Worker } = require("node:worker_threads");
    const w = new Worker(path.join(__dirname, "store-snapshot-worker.cjs"), { workerData: { persistent: true } });
    // Keep the reusable worker from holding a process alive if close() is skipped.
    w.unref();
    w.on("message", (msg) => {
      if (!inflight || !msg || msg.id !== inflight.id) return;
      const cur = inflight;
      inflight = null;
      w.unref();
      if (msg.ok === true && msg.temporary === cur.expectedTemporary) {
        cur.resolve(msg.temporary);
      } else {
        clearDeltaState();
        cur.reject(Object.assign(new Error("Snapshot staging failed"), { code: msg.code || "STORE_STAGE_WORKER_FAILED" }));
      }
    });
    w.on("error", (error) => {
      if (worker === w) dropWorker(error);
    });
    w.on("exit", (code) => {
      if (worker === w) {
        worker = null;
        clearDeltaState();
        if (inflight) {
          const cur = inflight;
          inflight = null;
          cur.reject(Object.assign(new Error("Snapshot staging failed"), { code: code ? "STORE_STAGE_WORKER_FAILED" : "STORE_STAGE_WORKER_EXITED" }));
        }
      }
    });
    worker = w;
    return w;
  }

  function diffSessionsMap(obj) {
    const keys = [];
    const changed = [];
    const busyPatches = [];
    const seen = new Set();
    const seenBusy = new Set();
    const rawKeys = Object.keys(obj);
    for (let i = 0; i < rawKeys.length; i++) {
      const k = rawKeys[i];
      const v = obj[k];
      if (v === undefined) continue;
      keys.push(k);
      seen.add(k);
      if (v && typeof v === "object" && !Array.isArray(v) && v.busy && Array.isArray(v.messages) && v.messages.length > 2) {
        seenBusy.add(k);
        sentSessions.delete(k);
        let msgMap = sentBusyMessages.get(k);
        if (!msgMap) {
          msgMap = new Map();
          sentBusyMessages.set(k, msgMap);
        }
        const keyOrder = Object.keys(v);
        const fields = Object.create(null);
        for (let fi = 0; fi < keyOrder.length; fi++) {
          const fk = keyOrder[fi];
          if (fk === "messages" || v[fk] === undefined) continue;
          fields[fk] = v[fk];
        }
        const messageKeys = new Array(v.messages.length);
        const changedMessages = [];
        const seenMsgIds = new Set();
        for (let mIdx = 0; mIdx < v.messages.length; mIdx++) {
          const m = v.messages[mIdx];
          const msig = messageCacheSig(m);
          if (msig !== null) {
            const mid = m.id;
            seenMsgIds.add(mid);
            messageKeys[mIdx] = mid;
            const prev = msgMap.get(mid);
            if (!prev || prev.ref !== m || prev.sig !== msig || prev.text !== m.text || prev.finalText !== m.finalText) {
              changedMessages.push([mIdx, mid, m]);
              msgMap.set(mid, { ref: m, sig: msig, text: m.text, finalText: m.finalText });
            }
          } else {
            if (m && typeof m === "object" && typeof m.id === "string" && m.id) msgMap.delete(m.id);
            messageKeys[mIdx] = null;
            changedMessages.push([mIdx, null, m]);
          }
        }
        if (msgMap.size > seenMsgIds.size) {
          for (const mid of msgMap.keys()) if (!seenMsgIds.has(mid)) msgMap.delete(mid);
        }
        busyPatches.push({ key: k, keyOrder, fields, messageKeys, changedMessages });
        continue;
      }
      const sig = sessionCacheSig(v);
      const prev = sig !== null ? sentSessions.get(k) : null;
      if (!prev || prev.ref !== v || prev.sig !== sig) {
        changed.push([k, v]);
        if (sig !== null) sentSessions.set(k, { ref: v, sig });
        else sentSessions.delete(k);
      }
    }
    if (sentSessions.size > seen.size) {
      for (const k of sentSessions.keys()) if (!seen.has(k)) sentSessions.delete(k);
    }
    if (sentBusyMessages.size > seenBusy.size) {
      for (const k of sentBusyMessages.keys()) if (!seenBusy.has(k)) sentBusyMessages.delete(k);
    }
    return { keys, changed, busyPatches };
  }

  function diffMap(obj, sentMap, sigOf) {
    const keys = [];
    const changed = [];
    const seen = new Set();
    const rawKeys = Object.keys(obj);
    for (let i = 0; i < rawKeys.length; i++) {
      const k = rawKeys[i];
      const v = obj[k];
      if (v === undefined) continue;
      keys.push(k);
      seen.add(k);
      const sig = sigOf(v);
      const prev = sig !== null ? sentMap.get(k) : null;
      if (!prev || prev.ref !== v || prev.sig !== sig) {
        changed.push([k, v]);
        if (sig !== null) sentMap.set(k, { ref: v, sig });
        else sentMap.delete(k);
      }
    }
    if (sentMap.size > seen.size) {
      for (const k of sentMap.keys()) if (!seen.has(k)) sentMap.delete(k);
    }
    return { keys, changed };
  }

  function buildDeltaPayload(id, file, state, tag) {
    if (!state || typeof state !== "object" || Array.isArray(state)) return null;
    const hasSessions = state.sessions && typeof state.sessions === "object" && !Array.isArray(state.sessions);
    const hasArtifacts = state.artifacts && typeof state.artifacts === "object" && !Array.isArray(state.artifacts);
    if (!hasSessions && !hasArtifacts) return null;
    const topKeys = [];
    const topValues = Object.create(null);
    const rawKeys = Object.keys(state);
    for (let i = 0; i < rawKeys.length; i++) {
      const k = rawKeys[i];
      const v = state[k];
      if (v === undefined) continue;
      topKeys.push(k);
      if ((k === "sessions" && hasSessions) || (k === "artifacts" && hasArtifacts)) continue;
      topValues[k] = v;
    }
    const sessionsDelta = hasSessions ? diffSessionsMap(state.sessions) : null;
    const artifactsDelta = hasArtifacts ? diffMap(state.artifacts, sentArtifacts, artifactCacheSig) : null;
    const resetCache = needsWorkerReset;
    needsWorkerReset = false;
    return {
      id,
      file,
      tag,
      delta: true,
      resetCache,
      topKeys,
      topValues,
      sessionKeys: sessionsDelta ? sessionsDelta.keys : null,
      changedSessions: sessionsDelta ? sessionsDelta.changed : null,
      busySessionPatches: sessionsDelta && sessionsDelta.busyPatches.length ? sessionsDelta.busyPatches : null,
      artifactKeys: artifactsDelta ? artifactsDelta.keys : null,
      changedArtifacts: artifactsDelta ? artifactsDelta.changed : null,
    };
  }

  return {
    stage({ file, state, tag }) {
      if (closed) return Promise.reject(Object.assign(new Error("Snapshot stager closed"), { code: "STORE_CLOSED" }));
      const expectedTemporary = `${file}.tmp-${tag}`;
      return new Promise((resolve, reject) => {
        try {
          const w = ensureWorker();
          const id = ++nextReqId;
          inflight = { id, expectedTemporary, resolve, reject };
          // Keep process alive while an active disk write is in flight.
          w.ref();
          if (useDelta) {
            const payload = buildDeltaPayload(id, file, state, tag);
            if (payload) {
              w.postMessage(payload);
              return;
            }
          }
          w.postMessage({ id, file, state, tag });
        } catch (error) {
          dropWorker(error);
        }
      });
    },
    clearCache() {
      clearDeltaState();
    },
    async close() {
      closed = true;
      clearDeltaState();
      const w = worker;
      worker = null;
      if (inflight) {
        const cur = inflight;
        inflight = null;
        cur.reject(Object.assign(new Error("Snapshot stager closed"), { code: "STORE_CLOSED" }));
      }
      if (w) {
        try { w.removeAllListeners(); } catch (_) {}
        try { await w.terminate(); } catch (_) {}
      }
    },
  };
}

function stageSnapshotInWorker({ file, state, tag }) {
  const { Worker } = require("node:worker_threads");
  return new Promise((resolve, reject) => {
    // postMessage/workerData takes a structured clone: its measured main-thread
    // cost remains real, but JSON serialization and disk/fsync run off thread.
    const worker = new Worker(path.join(__dirname, "store-snapshot-worker.cjs"), { workerData: { file, state, tag } });
    let result, failure;
    worker.once("message", value => { result = value; });
    worker.once("error", error => { failure = error; });
    worker.once("exit", code => {
      if (failure) { reject(failure); return; }
      if (code !== 0 || result?.ok !== true || result.temporary !== `${file}.tmp-${tag}`) {
        reject(Object.assign(new Error("Snapshot staging failed"), { code: result?.code || "STORE_STAGE_WORKER_FAILED" })); return;
      }
      resolve(result.temporary);
    });
  });
}
module.exports = { saveSnapshot, saveSnapshotParts, atomicJson, stagedJson, stagedBytes, stagedParts, commitSnapshot, stageSnapshotInWorker, createWorkerSnapshotStager, createIncrementalStateSerializer, retryTransientFsSync, unlinkWithRetry, COMPACT_REV };
