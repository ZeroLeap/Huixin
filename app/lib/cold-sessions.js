"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { isDeepStrictEqual } = require("node:util");
const { deflateRawSync, inflateRawSync } = require("node:zlib");
const { stagedBytes, retryTransientFsSync, unlinkWithRetry } = require("./store-persistence");
const { coldSummary, coldSummaries } = require("./session-summary");

const IDLE_MS = 60 * 60 * 1000;
const HOT_PREFIX_THRESHOLD = 1024 * 1024;
const MAX_DEFLATED_SOURCE = 96 * 1024 * 1024;
const BODY_FORMAT = "huixin-session-body";
const BODY_PREFIX = Buffer.from('{"format":"' + BODY_FORMAT + '","version":1,');
const OPEN = new Set(["starting", "initializing", "queued", "running", "streaming", "stopping", "paused",
  "waiting", "waiting_approval", "waiting_input"]);
const uncertain = receipt => ["submitting", "unknown"].includes(receipt?.state);
const digest = buffer => crypto.createHash("sha256").update(buffer).digest("hex");
const safeId = id => typeof id === "string" && /^[A-Za-z0-9_-]{1,120}$/.test(id) &&
  !/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(id);
const lazy = new WeakMap();
const prefixes = new WeakMap();
const failedReads = new WeakSet();

function unavailable(cause) {
  return Object.assign(new Error("会话正文读取或完整性校验失败，请检查本地会话文件"), {
    code: "SESSION_BODY_UNAVAILABLE", statusCode: 503, cause,
  });
}

function bodyDirectory(dataDir, create = false) {
  const root = path.join(dataDir, "sessions");
  if (create) retryTransientFsSync(() => fs.mkdirSync(root, { recursive: true, mode: 0o700 }));
  const stat = retryTransientFsSync(() => fs.lstatSync(root, { throwIfNoEntry: false }));
  if (!stat && !create) return null;
  if (!stat?.isDirectory() || stat.isSymbolicLink()) throw unavailable();
  return root;
}

function fileSize(file) {
  const info = retryTransientFsSync(() => fs.lstatSync(file, { throwIfNoEntry: false }));
  if (!info) return null;
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) throw unavailable();
  return info.size;
}

function candidates({ dataDir, id, ref }) {
  const root = bodyDirectory(dataDir);
  if (!root) throw unavailable();
  const frozen = path.join(root, id + "." + ref.sha256 + ".json");
  if (ref.prefix === true) return [frozen];
  // The canonical file may have moved ahead of this particular state.json.
  return [path.join(root, id + ".json"), frozen];
}

function decode(buffer, id, ref) {
  if (ref && (buffer.length !== ref.bytes || digest(buffer) !== ref.sha256)) return null;
  const body = JSON.parse(buffer.toString("utf8"));
  if (body?.format !== BODY_FORMAT || body.version !== 1 || body.id !== id) throw unavailable();
  if (Object.hasOwn(body, "prefixDeflate")) {
    if ((ref && !ref.prefix) || Object.hasOwn(body, "messages") ||
        typeof body.prefixDeflate !== "string" || body.prefixDeflate.length > MAX_DEFLATED_SOURCE) throw unavailable();
    const compressed = Buffer.from(body.prefixDeflate, "base64");
    const bytes = inflateRawSync(compressed, { maxOutputLength: MAX_DEFLATED_SOURCE });
    body.messages = JSON.parse(bytes.toString("utf8"));
  }
  if (!Array.isArray(body.messages) || ref && body.messages.length !== ref.count) throw unavailable();
  return body;
}

function readBody(entry) {
  try {
    for (const file of candidates(entry)) {
      if (fileSize(file) !== entry.ref.bytes) continue;
      const body = decode(retryTransientFsSync(() => fs.readFileSync(file)), entry.id, entry.ref);
      if (body) { failedReads.delete(entry.ref); return body; }
    }
  } catch (error) { failedReads.add(entry.ref); throw unavailable(error); }
  failedReads.add(entry.ref);
  throw unavailable();
}

// Full-text search visits one file at a time without making those sessions
// resident. A concurrent promotion to hot takes priority over the disk copy.
async function readSessionMessages(session, { signal } = {}) {
  signal?.throwIfAborted();
  const entry = lazy.get(session);
  if (!entry) return session.messages || [];
  try {
    for (const file of candidates(entry)) {
      if (fileSize(file) !== entry.ref.bytes) continue;
      const buffer = await fs.promises.readFile(file, { signal });
      signal?.throwIfAborted();
      if (!lazy.has(session)) return session.messages;
      const body = decode(buffer, entry.id, entry.ref);
      if (body) { failedReads.delete(entry.ref); return body.messages; }
    }
  } catch (error) {
    signal?.throwIfAborted();
    if (!lazy.has(session)) return session.messages;
    failedReads.add(entry.ref);
    throw unavailable(error);
  }
  failedReads.add(entry.ref);
  throw unavailable();
}

function peekMessages(session) {
  const entry = lazy.get(session);
  return entry ? readBody(entry).messages : session?.messages;
}

// The shard digest protects both ordering and the identity of any holes.
// Match the corresponding live rows before allowing migration or export.
function joinPrefix(rows, slots, tail) {
  if (!Array.isArray(slots) || tail.length < slots.length + 2) throw unavailable();
  const merged = [];
  let index = 0;
  for (const [i, slot] of slots.entries()) {
    if (!Array.isArray(slot) || slot.length !== 2 || !Number.isSafeInteger(slot[0]) ||
        slot[0] < merged.length || slot[0] >= rows.length + i ||
        !slot[1] || typeof slot[1] !== "string" || tail[i]?.id !== slot[1]) throw unavailable();
    while (merged.length < slot[0]) merged.push(rows[index++]);
    merged.push(tail[i]);
  }
  return merged.concat(rows.slice(index), tail.slice(slots.length));
}

function restoreColdSessions(sessions, dataDir, { prefixesOnly = false } = {}) {
  for (const [id, session] of Object.entries(sessions || {})) {
    if (!session || !Object.hasOwn(session, "_bodyV1")) continue;
    const ref = session._bodyV1;
    const prefix = ref?.prefix === true;
    if (prefixesOnly && !prefix) continue;
    if (!dataDir || !safeId(id) || session.id !== id ||
        !Number.isSafeInteger(ref?.bytes) || ref.bytes < 1 || typeof ref.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(ref.sha256) ||
        !Number.isSafeInteger(ref.count) || ref.count < 1 ||
        (prefix ? !Array.isArray(session.messages) : Object.hasOwn(session, "messages") ||
          !Number.isInteger(ref.lastIndex) || ref.lastIndex < -1 || ref.lastIndex >= ref.count) ||
        (ref.members != null && (!Array.isArray(ref.members) || ref.members.some(v => typeof v !== "string")))) {
      throw new SyntaxError("会话正文索引无效");
    }
    const entry = { id, ref, dataDir };
    if (prefix) {
      // Active sessions must be whole BEFORE mirror restoration, restart
      // evidence checks and migrations. Never recover from a tail alone.
      const { messages: rows, inlineSlots = [] } = readBody(entry);
      session.messages = joinPrefix(rows, inlineSlots, session.messages);
      prefixes.set(session, { ref, rows: copyRows(rows), inlineSlots });
      delete session._bodyV1;
      continue;
    }
    delete session._bodyV1;
    lazy.set(session, entry);
    coldSummaries.set(session, ref);
    function hydrate() {
      const body = readBody(entry);
      // Install both fields only after verification. A failed read remains
      // retryable and a subsequent unrelated save still sees the original ref.
      const property = value => ({ value, enumerable: true, configurable: true, writable: true });
      Object.defineProperties(session, {
        messages: property(body.messages), originalTask: property(body.originalTask ?? ""),
      });
      coldSummaries.delete(session);
      lazy.delete(session);
    }
    for (const key of ["messages", "originalTask"]) {
      Object.defineProperty(session, key, { configurable: true, enumerable: true,
        get() { hydrate(); return session[key]; },
        set(value) { hydrate(); session[key] = value; },
      });
    }
  }
}

function settledMessage(m) {
  if (!m) return true;
  if (OPEN.has(m.status) || m.executionEnded === null || m.deliveryState === "preparing" ||
      (m.laneSessionId && !m.laneMessageId) || (m.role === "fanout" && m.children?.some?.(c => OPEN.has(c?.status)))) return false;
  for (const cards of [m.approvals, m.userInputs, m.interactionRequests]) {
    if (Array.isArray(cards) && cards.some(c => c?.status === "pending")) return false;
  }
  return true;
}

function settled(messages) {
  return Array.isArray(messages) && messages.length > 0 && messages.every(settledMessage);
}

function isCandidate(s, id, cutoff, active) {
  if (!s || s.id !== id || !safeId(id) || s.busy || s.stopState || s.stopError || active.has(id) ||
      uncertain(s.steerDelivery) || Object.values(s.steerDeliveries || {}).some(uncertain)) return false;
  if (s.archived === true) return true;
  // Pinning controls sidebar order, not whether settled messages stay inline.
  return Date.parse(s.lastActivityAt || s.updatedAt || s.createdAt) <= cutoff;
}

function install(file, bytes, io, tag) {
  const temporary = stagedBytes(file, bytes, io, tag);
  try { retryTransientFsSync(() => io.renameSync(temporary, file)); }
  catch (error) {
    try { unlinkWithRetry(temporary, io); } catch (cleanup) { error.cleanupCode = cleanup.code; }
    throw error;
  }
}

function writeBody(root, session, io, tag) {
  const { id, messages, originalTask } = session;
  const bytes = Buffer.from(JSON.stringify({ format: BODY_FORMAT, version: 1, id, messages, originalTask }));
  const ref = { sha256: digest(bytes), bytes: bytes.length, ...coldSummary(session) };
  const canonical = path.join(root, id + ".json");
  if (fileSize(canonical) != null) {
    const old = retryTransientFsSync(() => fs.readFileSync(canonical));
    const hash = digest(old);
    if (hash === ref.sha256) return ref;
    decode(old, id); // Never overwrite an unrelated or malformed file.
    // Freeze the previous bytes BEFORE replacing the canonical path. Even a
    // superseded worker, failed head commit or last-good recovery can still
    // open precisely the version pinned by its own digest.
    const previous = path.join(root, id + "." + hash + ".json");
    if (fileSize(previous) == null) install(previous, old, io, tag);
    else if (digest(retryTransientFsSync(() => fs.readFileSync(previous))) !== hash) throw unavailable();
  }
  install(canonical, bytes, io, tag);
  return ref;
}

function coldHead(session, ref) {
  const head = {};
  for (const key of Object.keys(session)) {
    if (key !== "messages" && key !== "originalTask" && key !== "__proto__") head[key] = session[key];
  }
  head._bodyV1 = ref;
  return head;
}

// A streaming tail changes rev on every token. Compare only the settled
// prefix against a detached snapshot (including nested receipts and edits).
// Copy the containers, sharing immutable strings such as long tool output.
function copyRows(value) {
  if (!value || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(copyRows);
  const copy = Object.getPrototypeOf(value) === null ? Object.assign(Object.create(null), value) : { ...value };
  for (const key of Object.keys(copy)) copy[key] = copyRows(copy[key]);
  return copy;
}

// First promotion may write dozens of MiB on a busy disk. Compress only
// immutable prefixes and only when the JSON envelope still saves space.
function prefixBytes(id, messages, inlineSlots) {
  const rows = Buffer.from(JSON.stringify(messages));
  const header = { format: BODY_FORMAT, version: 1, id };
  if (inlineSlots.length) header.inlineSlots = inlineSlots;
  if (rows.length <= MAX_DEFLATED_SOURCE) {
    const compressed = deflateRawSync(rows, { level: 1 });
    if (compressed.length * 1.5 < rows.length) {
      return Buffer.from(JSON.stringify({ ...header, prefixDeflate: compressed.toString("base64") }));
    }
  }
  return Buffer.concat([Buffer.from(JSON.stringify(header).slice(0, -1) + ',"messages":'), rows, Buffer.from("}")]);
}

function hotPrefix(session, liveTasks, previous, root, io, tag) {
  const { id, messages } = session;
  if (!Array.isArray(messages) || messages.length < 3) return null;
  const cached = prefixes.get(session);
  const count = cached?.ref.count || 0;
  // An unlinked lane placeholder may survive a recall forever. Pin it and
  // other unresolved rows in the main file without pinning the entire suffix.
  const prefix = [], inlineSlots = [];
  let knownSlots = 0;
  for (let i = 0; i < messages.length - 2; i++) {
    const msg = messages[i];
    if (settledMessage(msg) && !liveTasks.has(msg?.taskId)) {
      prefix.push(msg);
      if (prefix.length === count) knownSlots = inlineSlots.length;
    } else {
      if (!msg?.id || typeof msg.id !== "string") break;
      inlineSlots.push([i, msg.id]);
    }
  }
  const end = prefix.length;
  if (!end) return null;
  const reusable = count && count <= end && previous === cached.ref &&
    isDeepStrictEqual(cached.inlineSlots, inlineSlots.slice(0, knownSlots)) &&
    isDeepStrictEqual(cached.rows, prefix.slice(0, count)) &&
    fileSize(path.join(root(), id + "." + previous.sha256 + ".json")) === previous.bytes;

  // Don't roll a multi-megabyte prefix forward on each completed message.
  // A conservative estimator keeps small sessions off the JSON hot path while
  // accounting for diffs, texts, thoughts and activity so tool-heavy threads
  // actually shard instead of bloating state.json.
  let size = 0;
  for (let i = reusable ? count : 0; i < end && size < HOT_PREFIX_THRESHOLD; i++) {
    const msg = prefix[i];
    size += 256 + (msg?.text?.length || 0) + (msg?.finalText?.length || 0);
    if (Array.isArray(msg?._toolRowsV1)) size += msg._toolRowsV1.length * 160;
    const ex = msg?.execution;
    if (!ex || typeof ex !== "object") continue;
    if (typeof ex.turnDiff === "string") size += ex.turnDiff.length;
    if (Array.isArray(ex.thoughts)) {
      for (const th of ex.thoughts) size += 64 + (typeof th?.text === "string" ? th.text.length : 0);
    }
    if (Array.isArray(ex.activity)) {
      for (const act of ex.activity) size += 64 + (typeof act?.text === "string" ? act.text.length : 0);
    }
    const items = ex.items;
    if (!Array.isArray(items)) continue;
    for (const item of items) {
      size += 256 + (item?.title?.length || 0) + (item?.detail?.length || 0) +
        (item?.output?.length || 0) + (item?.command?.length || 0);
      if (Array.isArray(item?.texts)) {
        for (const t of item.texts) size += typeof t === "string" ? t.length : 0;
      }
      if (Array.isArray(item?.diffs)) {
        for (const d of item.diffs) {
          size += 64 + (typeof d?.oldText === "string" ? d.oldText.length : 0) +
            (typeof d?.newText === "string" ? d.newText.length : 0) +
            (typeof d?.diff === "string" ? d.diff.length : 0);
        }
      }
    }
  }
  if (size < HOT_PREFIX_THRESHOLD) return reusable ? previous : null;
  while (inlineSlots.length && inlineSlots.at(-1)[0] === end + inlineSlots.length - 1) inlineSlots.pop();
  const bytes = prefixBytes(id, prefix, inlineSlots);
  const ref = { prefix: true, sha256: digest(bytes), bytes: bytes.length, count: end };
  const file = path.join(root(), id + "." + ref.sha256 + ".json");
  if (fileSize(file) === null) install(file, bytes, io, tag);
  else if (digest(retryTransientFsSync(() => fs.readFileSync(file))) !== ref.sha256) throw unavailable();
  prefixes.set(session, { ref, rows: copyRows(prefix), inlineSlots });
  return ref;
}

function createColdStorage(dataDir, io, state) {
  const cache = new WeakMap();
  const pendingCleanup = new Set();
  const pinned = sessions => new Map(Object.entries(sessions).flatMap(([id, s]) => {
    const ref = lazy.get(s)?.ref || s?._bodyV1;
    return ref ? [[id, ref]] : [];
  }));
  let previous = pinned(state.sessions);
  for (const [id, session] of Object.entries(state.sessions)) {
    const prefix = prefixes.get(session);
    if (prefix) previous.set(id, prefix.ref);
  }
  let sweep = true, checkedDirectory;
  // Do not rotate a broken head over a usable backup. Check existence/size
  // after startup or namespace changes, but read/hash actual bytes only on
  // demand. A known integrity failure also blocks rotation until repaired.
  function canRotate() {
    if (!previous.size) return true;
    const dir = bodyDirectory(dataDir);
    if (!dir) return false;
    const stamp = retryTransientFsSync(() => fs.lstatSync(dir, { bigint: true })).mtimeNs;
    for (const [id, ref] of previous) {
      if (failedReads.has(ref)) return false;
      if (stamp !== checkedDirectory && !candidates({ id, dataDir, ref }).some(file => fileSize(file) === ref.bytes)) return false;
    }
    checkedDirectory = stamp;
    return true;
  }
  function project(state, now, tag) {
    const cutoff = Date.parse(now) - IDLE_MS;
    const active = new Set(), liveTasks = new Set();
    for (const task of Object.values(state.tasks || {})) {
      if (task && (OPEN.has(task.status) || task.executionEnded === null || uncertain(task.steerDelivery) ||
          (task.workflowId && task.nativeExecutionEvidence?.state === "unverified_after_restart"))) {
        active.add(task.sessionId);
        if (task.id) liveTasks.add(task.id);
      }
    }
    const sessions = { ...state.sessions };
    let root;
    const ensureRoot = () => root ||= bodyDirectory(dataDir, true);
    for (const [id, session] of Object.entries(sessions)) {
      let ref = lazy.get(session)?.ref;
      if (!isCandidate(session, id, cutoff, active) || (!ref && !settled(session.messages))) {
        cache.delete(session);
        if (session?.id === id && safeId(id)) {
          const prefix = hotPrefix(session, liveTasks, previous.get(id), ensureRoot, io, tag);
          if (prefix) {
            const { inlineSlots } = prefixes.get(session);
            const tail = inlineSlots.map(([index]) => session.messages[index])
              .concat(session.messages.slice(prefix.count + inlineSlots.length));
            sessions[id] = { ...session, messages: tail, _bodyV1: prefix };
            if (prefix !== previous.get(id)) pendingCleanup.add(id);
          } else prefixes.delete(session);
        }
        continue;
      }
      prefixes.delete(session);
      if (!ref) {
        const messages = session.messages;
        const last = cache.get(session);
        // As with the incremental snapshot serializer, mutations advance rev.
        // Also detect replaced messages and same-length edits of visible text.
        if (last && previous.get(id) === last.ref && session.rev > 0 && last.rev === session.rev && last.originalTask === session.originalTask &&
            last.rows.length === messages.length &&
            last.rows.every((row, i) => row.msg === messages[i] && row.text === row.msg?.text &&
              row.finalText === row.msg?.finalText && row.status === row.msg?.status &&
              row.steer === JSON.stringify(row.msg?.groupSteerDeliveries)) &&
            fileSize(path.join(root ||= bodyDirectory(dataDir, true), id + ".json")) === last.ref.bytes) {
          ref = last.ref;
        } else {
          root ||= bodyDirectory(dataDir, true);
          ref = writeBody(root, session, io, tag);
          cache.set(session, { ref, rev: session.rev, originalTask: session.originalTask,
            rows: messages.map(msg => ({ msg, text: msg?.text, finalText: msg?.finalText,
              status: msg?.status, steer: JSON.stringify(msg?.groupSteerDeliveries) })) });
          pendingCleanup.add(id);
        }
      }
      sessions[id] = coldHead(session, ref);
    }
    return { ...state, sessions };
  }

  // Only called AFTER the owner commits a head. Keep both generations, even
  // when an older stream save was superseded while its body was being staged.
  function committed(snapshot, removed, holdBackup = false) {
    const current = pinned(snapshot.sessions);
    const prior = previous;
    previous = current; // The disk head has advanced even if cleanup fails.
    if (holdBackup) { sweep = true; return; }
    for (const [id, ref] of prior) if (ref.sha256 !== current.get(id)?.sha256) pendingCleanup.add(id);
    for (const id of removed || []) if (safeId(id) && !Object.hasOwn(snapshot.sessions, id)) pendingCleanup.add(id);
    if (sweep || pendingCleanup.size) {
      const root = bodyDirectory(dataDir);
      const files = root ? retryTransientFsSync(() => fs.readdirSync(root)) : [];
      for (const name of files) {
        const match = /^([A-Za-z0-9_-]+)(?:\.([a-f0-9]{64}))?\.json$/.exec(name);
        if (!match || !safeId(match[1])) continue;
        const [, id, hash] = match;
        // After a restart the retiring version may still be referenced only
        // by the previous last-good. Only collect files of known sessions.
        if (!pendingCleanup.has(id) && !(sweep && Object.hasOwn(snapshot.sessions, id))) continue;
        const main = current.get(id), backup = removed ? main : prior.get(id);
        // A hot prefix never reads the canonical cold file. Once both heads
        // have transitioned to hashes, that file may be collected too.
        if (hash ? (hash === main?.sha256 || hash === backup?.sha256) :
            ((main && !main.prefix) || (backup && !backup.prefix))) continue;
        const file = path.join(root, name);
        if (fileSize(file) === null) continue;
        const bytes = retryTransientFsSync(() => fs.readFileSync(file));
        // Filename alone is not proof of ownership, especially on the first
        // sweep of a pre-existing directory. Never remove a foreign file.
        if (!bytes.subarray(0, BODY_PREFIX.length).equals(BODY_PREFIX)) {
          if (prior.has(id) || current.has(id)) throw unavailable();
          continue;
        }
        if (hash && digest(bytes) !== hash) throw unavailable();
        decode(bytes, id);
        unlinkWithRetry(file, io);
      }
      for (const id of pendingCleanup) if (removed || prior.get(id)?.sha256 === current.get(id)?.sha256) pendingCleanup.delete(id);
      sweep = false;
    }
  }
  return { project, committed, canRotate };
}

module.exports = { createColdStorage, restoreColdSessions, readSessionMessages, peekMessages,
  sessionBodySize: session => lazy.get(session)?.ref.bytes ?? null };
