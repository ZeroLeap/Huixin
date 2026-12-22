"use strict";
const { remoteSessionSummary, lightSession, localSessionSummary } = require("./session-summary");
const { publicArtifact } = require("./artifacts");
const { MAX_BUFFER_FILE, MAX_FILE } = require("./attachments");
const { mp4Header } = require("./workspace-files");
const { steerBlocked } = require("./queue-selection");
const { searchSessions } = require("./session-search");
const { createEventStreams } = require("./event-stream");
const { createEventWriter, eventFrame } = require("./event-writer");
const { isResourceRoute, serveResourceRoute } = require("./resource-http");
const { isWorkbenchRoute, serveWorkbenchRoute } = require("./workbench-http");
const { isExtensionRoute, serveExtensionRoute } = require("./extensions-http");
const { createExtensionsHost } = require("./extensions-host");
const { createReleaseChecker } = require("./release-check");
const { createPluginMarket } = require("./plugin-market");
const { createLibraryWatcher } = require("./library-watcher");
const { isValidIntelligentUiMode } = require("./intelligent-ui-prompt");
const {
  defaultAppDataDirectory,
  storageConfigPath,
  defaultStandaloneDataRoot,
  inspectStorageUsage,
  cleanupStorage,
  relocateDataRoot,
} = require("./storage-manager");

const fs = require("fs");
const http = require("http");
const path = require("path");
const crypto = require("node:crypto");
const { Transform } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const { promisify } = require("node:util");
const { createGzip, gzip: gzipAsync } = require("node:zlib");
const gzipBuffer = promisify(gzipAsync);
const {EventEmitter} = require("node:events");
const { URL } = require("url");
const { attachBackendServices } = require("./backend-services");
const { createNativeAgentActivity } = require("./native-agent-activity");
const { publicCredentialFailure } = require("./model-sources");
const { SPACE_PREPARED } = require("./spaces");
const { captureSubmittedDraft } = require("./draft-consumption");
const { normalizeErrorInfo } = require("../../probes/lib/error-info");
const { redactString } = require("../../probes/lib/redact");

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
};

const BASE_SECURITY_HEADERS = Object.freeze({
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "SAMEORIGIN",
  "Referrer-Policy": "no-referrer",
});

// Protects HTML pages against external script/object injection and clickjacking
// while allowing Huixin's local JS, inline pre-paint boot script, AudioWorklet
// blob modules, media/image blob previews, same-origin SSE/WS and embedded extensions.
const HTML_CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' blob:",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https: http:",
  "font-src 'self' data:",
  "media-src 'self' data: blob:",
  "connect-src 'self' ws: wss:",
  "frame-src 'self' https: http: blob: data:",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'self'",
].join("; ");

const AUTH_COOKIE_NAME = "hx_auth";
const AUTH_BOOTSTRAP_PATH = "/_mh/auth-bootstrap";
const AUTH_BOOTSTRAP_TTL_MS = 60_000;
const AUTH_BOOTSTRAP_MAX_CODES = 64;
const RELEASE_TAG_RE = /^(?:|v?\d+\.\d+\.\d+(?:[-+][A-Za-z0-9._-]+)?)$/;

function readAppPackageVersion() {
  for (const rel of ["../../package.json", "../../../package.json"]) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, rel), "utf8"));
      if (pkg && typeof pkg.version === "string" && /^\d+\.\d+\.\d+/.test(pkg.version.trim())) {
        return pkg.version.trim();
      }
    } catch (_) {}
  }
  return "0.6.0";
}
const APP_PACKAGE_VERSION = readAppPackageVersion();

function tokensMatch(candidate, expected) {
  if (typeof candidate !== "string" || typeof expected !== "string" || !candidate || !expected) return false;
  const a = crypto.createHash("sha256").update(candidate, "utf8").digest();
  const b = crypto.createHash("sha256").update(expected, "utf8").digest();
  return crypto.timingSafeEqual(a, b);
}

function readCookie(req, name) {
  const header = req && req.headers && req.headers.cookie;
  if (typeof header !== "string" || !header) return "";
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    if (part.slice(0, eq).trim() === name) {
      const raw = part.slice(eq + 1).trim();
      try { return decodeURIComponent(raw); } catch (_) { return raw; }
    }
  }
  return "";
}

function authCookieHeader(token) {
  return `${AUTH_COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/`;
}

function safeBootstrapNext(raw) {
  if (typeof raw !== "string" || !raw) return "/";
  if (!raw.startsWith("/") || raw.startsWith("//") || /[\r\n\\]/.test(raw) || raw.length > 256) return "/";
  return raw;
}

function isLocalHostname(host) {
  const h = String(host || "").replace(/^\[|\]$/g, "").toLowerCase();
  return h === "127.0.0.1" || h === "localhost" || h === "::1";
}

function hostParts(header) {
  const raw = String(header || "");
  if (raw.startsWith("[")) {
    const end = raw.indexOf("]");
    return { name: raw.slice(0, end + 1), port: raw.slice(end + 2) };
  }
  const idx = raw.lastIndexOf(":");
  if (idx === -1) return { name: raw, port: "" };
  return { name: raw.slice(0, idx), port: raw.slice(idx + 1) };
}

function isAllowedRequest(req, listenPort) {
  const { name, port } = hostParts(req.headers && req.headers.host);
  if (!isLocalHostname(name)) return false;
  if (Number(listenPort) > 0) {
    if (port && !/^\d{1,5}$/.test(port)) return false;
    const reqPort = port ? Number(port) : 80;
    if (reqPort !== Number(listenPort)) return false;
  }
  const origin = req.headers && req.headers.origin;
  if (origin) {
    try {
      const u = new URL(origin);
      if (!isLocalHostname(u.hostname)) return false;
    } catch (_) {
      return false;
    }
  }
  return true;
}

// Requests that change something must come from this app's own page or from
// a non-browser client. Browsers attach Origin to every such request, and a
// page served from another local port (any dev server, any other local tool)
// is a different origin even though its hostname is also 127.0.0.1. Without
// this check such a page could post to the API: the browser would hide the
// response from it, but the request would already have been carried out.
// Clients that send no Origin (the desktop shell's own requests, scripts) are
// unaffected. The remote bridge sends the origin of the address it connects
// to, which is by construction the Host of the same request.
function isSameOriginWrite(req) {
  const headers = req.headers || {};
  const origin = headers.origin;
  if (origin && origin !== `http://${headers.host}`) return false;
  const site = headers["sec-fetch-site"];
  if (site && site !== "same-origin" && site !== "none") return false;
  return true;
}

function send(res, status, body, headers) {
  const payload = body == null ? "" : Buffer.isBuffer(body) ? body : Buffer.from(String(body), "utf8");
  res.writeHead(status, {
    ...BASE_SECURITY_HEADERS,
    "Content-Type": "text/plain; charset=utf-8",
    "Content-Length": payload.length,
    "Cache-Control": "no-store",
    ...(headers || {}),
  });
  res.end(payload);
}

function validFileQuery(params) {
  if (params.has("preview") && (params.get("preview") !== "1" || params.has("raw"))) return false;
  if (params.has("offset") || params.has("previewRevision")) {
    if (!params.has("preview") || !/^[a-f0-9]{64}$/.test(params.get("previewRevision"))
        || !/^(0|[1-9]\d{0,15})$/.test(params.get("offset")) || !Number.isSafeInteger(Number(params.get("offset")))) return false;
  }
  return !params.has("videoRevision") || (params.get("raw") === "1" && /^[a-f0-9]{64}$/.test(params.get("videoRevision")));
}

// A single byte range is sufficient for Chromium's metadata probes and seeks.
// Do not allocate a buffer proportional to the requested range or file size.
function videoRange(value, size) {
  if (value === undefined) return [0, size - 1];
  const parts = /^bytes=(\d{0,16})-(\d{0,16})$/i.exec(value);
  if (!parts || (!parts[1] && !parts[2])) return null;
  const first = parts[1] ? Number(parts[1]) : Math.max(0, size - Number(parts[2]));
  const last = parts[1] && parts[2] ? Math.min(Number(parts[2]), size - 1) : size - 1;
  if (first > last || !Number.isSafeInteger(Number(parts[1])) || !Number.isSafeInteger(Number(parts[2]))) return null;
  return [first, last];
}

async function readPreviewFile(params, read) {
  try { return await read(); }
  catch (error) {
    if (error.statusCode === 415 && params.has("videoRevision")) {
      throw Object.assign(new Error("视频已变化，请重新打开"), { statusCode: 409 });
    }
    throw error;
  }
}

async function sendProjectVideo(req, res, file, revision) {
  if (file.kind !== "video" || !revision || file.revision !== revision) {
    sendJson(res, 409, { error: "视频已变化或缺少版本，请重新打开" }); return;
  }
  await sendFileRange(req, res, file.size, file.videoBytes, "video/mp4", disposition("inline", file.name));
}

async function sendFileRange(req, res, size, read, mime, contentDisposition) {
  const range = videoRange(req.headers.range, size);
  res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Accept-Ranges", "bytes");
  if (!range) { send(res, 416, "", { "Content-Range": "bytes */" + size }); return; }
  const [start, end] = range, partial = req.headers.range !== undefined;
  res.writeHead(partial ? 206 : 200, {
    ...BASE_SECURITY_HEADERS,
    "Content-Type": mime, "Content-Length": end - start + 1,
    "Content-Disposition": contentDisposition,
    "Content-Security-Policy": "sandbox; default-src 'none'", "Cache-Control": "no-store",
    ...(partial ? { "Content-Range": "bytes " + start + "-" + end + "/" + size } : {}),
  });
  try { await pipeline(read(start, end), res); }
  catch (error) {
    // A seek may close the old connection. Never append JSON to media bytes.
    if (!res.destroyed) res.destroy(error);
  }
}

function attachmentDownloadName(rec) {
  // Legacy records may contain path separators, controls or an unpaired surrogate.
  return String(rec.name || "download").slice(0, 180).toWellFormed()
    .replace(/[\p{Cc}\p{Bidi_Control}<>:"/\\|?*]/gu, "_");
}

async function streamAttachment(req, res, files, id, video) {
  const rec = files?.get(id);
  if (!rec) { sendJson(res, 404, { error: "附件不存在" }); return; }
  if (req.headers.range !== undefined && !videoRange(req.headers.range, rec.bytes)) {
    send(res, 416, "", { "Content-Range": "bytes */" + rec.bytes, "Accept-Ranges": "bytes",
      "X-Content-Type-Options": "nosniff", "Cross-Origin-Resource-Policy": "same-origin" });
    return;
  }
  const abort = new AbortController();
  const onClose = () => abort.abort();
  res.once("close", onClose);
  let source;
  try {
    source = await files.openVerified(id, { video, signal: abort.signal });
    const { head, bytes } = source;
    if (video && (rec.kind !== "file" || rec.mime !== "video/mp4" || !mp4Header(rec.name, head, rec.bytes))) {
      sendJson(res, 415, { error: "无法预览此视频，请检查 MP4 格式" }); return;
    }
    const text = rec.kind === "text";
    await sendFileRange(req, res, rec.bytes, bytes,
      video ? "video/mp4" : text ? "text/plain; charset=utf-8" : "application/octet-stream",
      text ? "inline" : disposition(video ? "inline" : "attachment", attachmentDownloadName(rec)));
  } finally {
    res.off("close", onClose);
    if (source) await source.close();
  }
}

async function receiveAttachmentStream(req, res, relay, sessionId) {
  const peer = String(req.socket.remoteAddress || "").replace(/^::ffff:/, "");
  if (!isLocalHostname(peer) || Number(hostParts(req.headers.host).port) !== req.socket.localPort
      || req.headers.origin !== "http://" + req.headers.host) {
    sendJson(res, 403, { error: "same_origin_required" }); return;
  }
  const length = req.headers["content-length"];
  if (!length) { sendJson(res, 411, { error: "需要提供附件大小" }); return; }
  const bytes = Number(length);
  if (!Number.isSafeInteger(bytes) || bytes > MAX_FILE) { sendJson(res, 413, { error: "单个附件不能超过 512MB" }); return; }
  if (req.headers["content-encoding"]) { sendJson(res, 415, { error: "仅支持原始附件内容" }); return; }
  let name, mime;
  try {
    name = decodeURIComponent(req.headers["x-mh-file-name"] || "");
    mime = decodeURIComponent(req.headers["x-mh-file-type"] || "application/octet-stream");
  } catch { sendJson(res, 400, { error: "附件信息编码无效" }); return; }
  if (!name.trim() || /[\\/\p{Cc}]/u.test(name) || name.length > 512 || mime.length > 255 || /[\p{Cc}]/u.test(mime)) {
    sendJson(res, 400, { error: "附件名称或类型无效" }); return;
  }
  const meta = await relay.addAttachmentStream(sessionId, {
    name, mime, bytes, clientRequestId: req.headers["x-mh-upload-id"],
  }, req, { deferPersist: true });
  sendJson(res, 201, meta);
}

function sendJson(res, status, obj) {
  const payload = Buffer.from(`${JSON.stringify(obj)}\n`, "utf8");
  sendJsonBytes(res, status, payload);
}

function sendJsonBytes(res, status, payload, headers = {}) {
  res.writeHead(status, {
    ...BASE_SECURITY_HEADERS,
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": payload.length,
    "Cache-Control": "no-store",
    ...headers,
  });
  res.end(payload);
}

function acceptsGzip(req) {
  return String(req.headers["accept-encoding"] || "").split(",").some(value => {
    const match = /^\s*gzip\s*(?:;\s*q=(0(?:\.\d{0,3})?|1(?:\.0{0,3})?))?\s*$/i.exec(value);
    return match && (match[1] === undefined || Number(match[1]) > 0);
  });
}

async function sendSession(req, res, relay, id, params) {
  const values = params.getAll("tail");
  if (values.length && (values.length !== 1 || !/^[1-9]\d{0,2}$/.test(values[0]) || Number(values[0]) > 200)) {
    return sendJson(res, 400, { error: "invalid_tail", message: "tail 必须为 1 到 200 之间的整数" });
  }
  const session = relay.getSession(id);
  let view = session;
  if (values.length) {
    const rows = session.messages || [];
    const total = rows.length;
    // Keep complete messages (including approvals and execution records),
    // always showing the newest one even if it exceeds the soft byte budget.
    let start = total, bytes = 0;
    const lower = Math.max(0, total - Number(values[0]));
    while (start > lower) {
      bytes += Buffer.byteLength(JSON.stringify(rows[start - 1] ?? null));
      if (bytes > 384 * 1024 && start < total) break;
      start--;
    }
    view = { ...session, messages: rows.slice(start), historyWindow: { total, start, hasMore: start > 0 } };
  }
  return sendSessionView(req, res, view);
}

async function sendSessionView(req, res, view) {
  // Snapshot the revision and all its rows before yielding to the next update.
  const bytes = Buffer.from(JSON.stringify(view) + "\n");
  const headers = { Vary: "Accept-Encoding" };
  if (bytes.length < 32 * 1024 || !acceptsGzip(req)) return sendJsonBytes(res, 200, bytes, headers);
  const compressed = await gzipBuffer(bytes, { level: 1 });
  if (!res.destroyed) sendJsonBytes(res, 200, compressed, { ...headers, "Content-Encoding": "gzip" });
}

function fnvMixStr(h1, h2, str) {
  const s = typeof str === "string" ? str : (str == null ? "" : String(str));
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 16777619);
    h2 = Math.imul(h2 ^ ((c + i) & 0xffff), 2166136261);
  }
  h1 = Math.imul(h1 ^ 0x1f, 16777619);
  h2 = Math.imul(h2 ^ 0x1e, 2166136261);
  return [h1, h2];
}

// Keep the public projection in relay.snapshot. Filtering its raw input here
// avoids cloning old prompts / resolving attachment metadata on every boot.
function bootstrapTasks(tasks, limit = 50) {
  const entries = Object.entries(tasks);
  if (entries.length <= limit) return tasks;
  entries.sort(([, a], [, b]) => String(a?.createdAt || "").localeCompare(String(b?.createdAt || "")));
  return Object.fromEntries(entries.filter(([, task], i) => {
    if (!task) return false;
    if (i >= entries.length - limit || ["queued", "starting", "running", "stopping"].includes(task.status)) return true;
    if (task.resumedBy) return false;
    return ["paused", "interrupted"].includes(task.status) || task.restartBlockedReason ||
      task.executionPhase === "unconfirmed" || task.deliveryState === "unknown" ||
      steerBlocked(task) ||
      (task.status === "failed" && (task.startedAt || task.nativeId) && task.executionEnded !== true);
  }));
}

async function bootstrapSummary(relay, selected) {
  let taskCount;
  function selectTasks(tasks) {
    taskCount = Object.keys(tasks).length;
    return bootstrapTasks(tasks);
  }
  const snapshot = await relay.bootstrapSnapshot({ selectTasks });
  // Embedded relays can implement the original, no-arguments snapshot API.
  const tasks = taskCount == null ? selectTasks(snapshot.tasks || {}) : snapshot.tasks;
  const all = snapshot.sessions || {};
  let previewError;
  const sessions = Object.fromEntries(Object.entries(all).map(([id, session]) => {
    if (id === selected) {
      // Verify the lazy body here, before JSON.stringify could fail the entire
      // bootstrap. Failed hydration leaves its getter intact for GET /:id.
      try {
        void session.messages;
        return [id, session];
      } catch (error) {
        if (error?.code !== "SESSION_BODY_UNAVAILABLE") throw error;
        previewError = { sessionId: id, code: error.code };
      }
    }
    return [id, localSessionSummary(session)];
  }));
  const scope = new Set();
  if (selected && Object.hasOwn(all, selected)) {
    scope.add(selected);
    for (const [memberId, id] of Object.entries(all[selected].groupLanes || {})) {
      const child = Object.hasOwn(all, id) && all[id];
      if (child?.parentSessionId === selected && child.groupLane?.parentSessionId === selected &&
          child.groupLane.memberId === memberId) scope.add(id);
    }
  }
  // Do not use listArtifacts here. It opens external diff blobs and returns
  // the entire collection when there is no selected session.
  const records = Object.keys(snapshot.artifacts || {});
  const artifacts = Object.create(null);
  if (scope.size) {
    for (const id of records) {
      const rec = snapshot.artifacts[id];
      if (scope.has(rec?.sessionId)) artifacts[id] = publicArtifact(rec);
    }
  }
  return { ...snapshot, sessions, ...(previewError ? { previewError } : {}),
    tasks, artifacts, taskCount, tasksTruncated: Object.keys(tasks).length < taskCount,
    artifactCount: records.length, artifactsTruncated: Object.keys(artifacts).length < records.length };
}

// A bare directory read must never open every cold file. Keep small legacy
// lists intact, and avoid serializing hot message bodies merely to size them.
function needsSessionSummaries(store, sessions) {
  if (sessions.length > 50) return true;
  let count = 0, chars = 0;
  for (const session of sessions) {
    if (store?.sessionBodySize?.(session) != null) return true;
    for (const message of session.messages || []) {
      count += 1 + (message?.execution?.items?.length || 0) + (message?.tools?.length || 0);
      chars += message?.text?.length || 0;
      if (count > 500 || chars > 512 * 1024) return true;
    }
  }
  return false;
}

const TASK_VERSION_RING_MAX = 8;
const taskCollectionRings = new WeakMap();
const taskPartHashCache = new WeakMap();

function computeTaskPartHash(t) {
  const st = t.status;
  const terminalSimple = (st === "completed" || st === "failed" || st === "cancelled" || st === "interrupted")
    && !t.queueReason && !t.steerDelivery && !t.errorInfo && !t.guideContinuation && !t.outputContinuation && !t.handoff
    && !(Array.isArray(t.artifactIds) && t.artifactIds.length);
  const inp = t.input && typeof t.input === "object" ? t.input : null;
  const attLen = inp && Array.isArray(inp.attachments) ? inp.attachments.length : 0;
  const refLen = inp && Array.isArray(inp.references) ? inp.references.length : 0;
  const durFalse = t.durability?.persisted === false;
  const stopReq = Boolean(t.stopRequested);
  const dispRef = Boolean(t.dispatchRefused);
  if (terminalSimple) {
    const c = taskPartHashCache.get(t);
    if (c && c.status === st && c.id === t.id && c.sessionId === t.sessionId
      && c.executionPhase === t.executionPhase && c.waitingState === t.waitingState
      && c.createdAt === t.createdAt && c.startedAt === t.startedAt && c.finishedAt === t.finishedAt
      && c.editedAt === t.editedAt && c.revertedAt === t.revertedAt && c.steeredAt === t.steeredAt
      && c.prioritizedAt === t.prioritizedAt && c.queueDeadlineAt === t.queueDeadlineAt
      && c.error === t.error && c.errorCode === t.errorCode && c.stopReason === t.stopReason && c.pausedReason === t.pausedReason
      && c.priority === t.priority && c.queueRank === t.queueRank && c.queueOrder === t.queueOrder
      && c.deliveryState === t.deliveryState && c.deliveryError === t.deliveryError
      && c.responseMessageId === t.responseMessageId && c.turnId === t.turnId && c.nativeId === t.nativeId
      && c.stopReq === stopReq && c.dispRef === dispRef
      && c.resumedFrom === t.resumedFrom && c.resumedBy === t.resumedBy && c.restartBlockedReason === t.restartBlockedReason
      && c.mergedIntoTaskId === t.mergedIntoTaskId && c.executionEnded === t.executionEnded
      && c.workflowId === t.workflowId && c.stepIndex === t.stepIndex && c.durFalse === durFalse
      && c.engine === t.engine && c.model === t.model && c.memberId === t.memberId
      && c.inp === inp && (!inp || (c.inpText === inp.text && c.inpGroupCtx === inp.groupContext
        && c.inpSpaceBrief === inp.spaceBrief && c.inpEngine === inp.engine && c.inpModel === inp.model
        && c.inpMemberId === inp.memberId && c.inpMode === inp.executionMode
        && c.attLen === attLen && c.refLen === refLen))) {
      return c;
    }
  }
  const inpText = inp && typeof inp.text === "string" ? inp.text : "";
  const qr = t.queueReason && typeof t.queueReason === "object" ? t.queueReason : null;
  const sd = t.steerDelivery && typeof t.steerDelivery === "object" ? t.steerDelivery : null;
  const ei = t.errorInfo && typeof t.errorInfo === "object" ? t.errorInfo : null;
  const parts = [
    t.id || "", t.sessionId || "", st || "", t.executionPhase || "", t.waitingState || "",
    t.createdAt || "", t.startedAt || "", t.finishedAt || "", t.editedAt || "", t.revertedAt || "", t.steeredAt || "",
    t.prioritizedAt || "", t.queueDeadlineAt || "",
    t.error || "", t.errorCode || "", t.stopReason || "", t.pausedReason || "", t.priority ?? "", t.queueRank ?? "", t.queueOrder ?? "",
    t.deliveryState || "", t.deliveryError || "", t.responseMessageId || "", t.turnId || "", t.nativeId || "",
    stopReq ? "1" : "0", dispRef ? "1" : "0",
    t.resumedFrom || "", t.resumedBy || "", t.restartBlockedReason || "", t.mergedIntoTaskId || "", t.executionEnded ?? "",
    t.workflowId || "", t.stepIndex ?? "", durFalse ? "0" : "1",
    t.engine || "", t.model || "", t.memberId || "",
    t.guideContinuation ? "1" : "0",
    t.outputContinuation ? JSON.stringify(t.outputContinuation) : "",
    t.handoff ? `${t.handoff.sourceTaskId || "1"}` : "",
    Array.isArray(t.artifactIds) && t.artifactIds.length ? JSON.stringify(t.artifactIds) : 0,
    ei ? `${ei.code || ""}:${ei.category || ""}:${ei.message || ""}` : "",
    qr ? `${qr.code || ""}:${qr.sessionId || ""}:${qr.label || ""}` : "",
    sd ? `${sd.state || ""}:${sd.requestId || sd.clientRequestId || ""}:${sd.confirmedAt || ""}:${sd.error || ""}` : "",
    inp ? `${inp.engine || ""}:${inp.model || ""}:${inp.memberId || ""}:${inp.executionMode || ""}:${attLen}:${refLen}:${typeof inp.groupContext === "string" ? inp.groupContext.length : 0}:${inpText.length}:${st === "queued" ? inpText : `${inpText.slice(0, 64)}:${inpText.slice(-64)}`}` : "",
  ].join("\x1f");
  const [th1, th2] = fnvMixStr(2166136261 >>> 0, 335903614 >>> 0, parts);
  const hash = `${(th1 >>> 0).toString(36)}:${(th2 >>> 0).toString(36)}`;
  const entry = {
    th1, th2, hash,
    id: t.id, sessionId: t.sessionId, status: st, executionPhase: t.executionPhase, waitingState: t.waitingState,
    createdAt: t.createdAt, startedAt: t.startedAt, finishedAt: t.finishedAt,
    editedAt: t.editedAt, revertedAt: t.revertedAt, steeredAt: t.steeredAt,
    prioritizedAt: t.prioritizedAt, queueDeadlineAt: t.queueDeadlineAt,
    error: t.error, errorCode: t.errorCode, stopReason: t.stopReason, pausedReason: t.pausedReason,
    priority: t.priority, queueRank: t.queueRank, queueOrder: t.queueOrder,
    deliveryState: t.deliveryState, deliveryError: t.deliveryError,
    responseMessageId: t.responseMessageId, turnId: t.turnId, nativeId: t.nativeId, stopReq, dispRef,
    resumedFrom: t.resumedFrom, resumedBy: t.resumedBy, restartBlockedReason: t.restartBlockedReason,
    mergedIntoTaskId: t.mergedIntoTaskId, executionEnded: t.executionEnded,
    workflowId: t.workflowId, stepIndex: t.stepIndex, durFalse,
    engine: t.engine, model: t.model, memberId: t.memberId,
    inp, inpText: inp?.text, inpGroupCtx: inp?.groupContext, inpSpaceBrief: inp?.spaceBrief,
    inpEngine: inp?.engine, inpModel: inp?.model, inpMemberId: inp?.memberId, inpMode: inp?.executionMode,
    attLen, refLen,
  };
  if (terminalSimple) taskPartHashCache.set(t, entry);
  return entry;
}

function recordTaskVersionRing(tasksObj, version, hashes) {
  let ring = taskCollectionRings.get(tasksObj);
  if (!ring) {
    ring = [];
    taskCollectionRings.set(tasksObj, ring);
  }
  if (ring.length && ring[ring.length - 1].version === version) return;
  const idx = ring.findIndex((entry) => entry.version === version);
  if (idx >= 0) ring.splice(idx, 1);
  ring.push({ version, hashes });
  if (ring.length > TASK_VERSION_RING_MAX) ring.shift();
}

function tasksCollectionVersion(tasksObj, filter) {
  if (!tasksObj || typeof tasksObj !== "object") return null;
  let h1 = 2166136261 >>> 0;
  let h2 = 335903614 >>> 0;
  let count = 0;
  const fSid = filter && filter.sessionId;
  const fStatus = filter && filter.status;
  const fWf = filter && filter.workflowId;
  const unfiltered = !fSid && !fStatus && !fWf && !filter?.limit;
  const byTaskId = unfiltered ? new Map() : null;
  if (filter?.limit) [h1, h2] = fnvMixStr(h1, h2, "limit=" + filter.limit);
  for (const t of Object.values(tasksObj)) {
    if (!t || typeof t !== "object") continue;
    if (fSid && t.sessionId !== fSid) continue;
    if (fStatus && t.status !== fStatus) continue;
    if (fWf && t.workflowId !== fWf) continue;
    count++;
    const e = computeTaskPartHash(t);
    h1 = Math.imul((h1 ^ e.th1) >>> 0, 16777619);
    h2 = Math.imul((h2 ^ ((e.th2 + count) >>> 0)) >>> 0, 2166136261);
    if (byTaskId && typeof t.id === "string" && t.id) byTaskId.set(t.id, e.hash);
  }
  const version = `tv1:${count}:${(h1 >>> 0).toString(36)}:${(h2 >>> 0).toString(36)}`;
  if (byTaskId) recordTaskVersionRing(tasksObj, version, byTaskId);
  return version;
}

function workflowsCollectionVersion(workflowsObj, sessionId) {
  if (!workflowsObj || typeof workflowsObj !== "object") return null;
  let h1 = 2166136261 >>> 0;
  let h2 = 335903614 >>> 0;
  let count = 0;
  for (const w of Object.values(workflowsObj)) {
    if (!w || typeof w !== "object") continue;
    if (sessionId && w.sessionId !== sessionId) continue;
    count++;
    const steps = Array.isArray(w.steps) ? w.steps : [];
    let stepSig = "";
    for (let i = 0; i < steps.length; i++) {
      const st = steps[i];
      if (st) stepSig += `${i}:${st.status || ""}:${st.taskId || ""}:${st.error || ""};`;
    }
    const parts = [w.id || "", w.sessionId || "", w.rev ?? "", w.updatedAt || "", w.status || "", w.currentStep ?? "", w.error || "", stepSig].join("\x1f");
    [h1, h2] = fnvMixStr(h1, h2, parts);
  }
  return `wv1:${count}:${(h1 >>> 0).toString(36)}:${(h2 >>> 0).toString(36)}`;
}

function readJson(req, limit = 1_000_000, limitMessage) {
  return new Promise((resolve, reject) => {
    const ct = String(req.headers["content-type"] || "");
    if (!ct.includes("application/json")) {
      const err = new Error("Content-Type 必须是 application/json");
      err.statusCode = 415;
      reject(err);
      return;
    }
    const chunks = [];
    let n = 0;
    let oversized = false;
    req.on("data", (c) => {
      n += c.length;
      if (n > limit) {
        oversized = true;
        chunks.length = 0;
        return;
      }
      if (!oversized) chunks.push(c);
    });
    req.on("end", () => {
      if (oversized) {
        const size = limit >= 1_000_000 ? `${Math.round(limit / 1_000_000)}MB` : `${Math.max(1, Math.round(limit / 1000))}KB`;
        const err = new Error(limitMessage || `请求内容过大，这个接口最多接收 ${size}`);
        err.statusCode = 413;
        reject(err);
        return;
      }
      if (!chunks.length) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch (_) {
        const err = new Error("JSON 无效");
        err.statusCode = 400;
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

function safePublicPath(publicDir, urlPath) {
  let decoded;
  try { decoded = decodeURIComponent((urlPath || "/").split("?")[0]); } catch (_) { return null; }
  const rel = decoded === "/" ? "index.html" : decoded.replace(/^\/+/, "");
  const abs = path.normalize(path.join(publicDir, rel));
  const root = path.normalize(publicDir);
  const relative = path.relative(root, abs);
  if (decoded.includes("\0") || relative.startsWith("..") || path.isAbsolute(relative)) return null;
  return abs;
}

const STATIC_CACHE_MAX_ENTRY_BYTES = 1024 * 1024;
const STATIC_CACHE_MAX_TOTAL_BYTES = 16 * 1024 * 1024;
const STATIC_GZIP_MIN_BYTES = 1024n;
const STATIC_GZIP_LEVEL = 4;
const STATIC_COMPRESSIBLE_EXTS = new Set([".js", ".css", ".html", ".svg", ".json", ".webmanifest", ".map"]);
const UI_ASSET_EXT_RE = /^\.(?:html|css|js|json|webmanifest|map|woff2?|svg|ico|png|jpe?g|webp|gif)$/;

function createStaticFileCache(options = {}) {
  const maxEntryBytes = Number.isFinite(options.maxEntryBytes) ? options.maxEntryBytes : STATIC_CACHE_MAX_ENTRY_BYTES;
  const maxTotalBytes = Number.isFinite(options.maxTotalBytes) ? options.maxTotalBytes : STATIC_CACHE_MAX_TOTAL_BYTES;
  const entries = new Map();
  let totalBytes = 0;
  let hits = 0;
  let misses = 0;

  function remove(file) {
    const existing = entries.get(file);
    if (!existing) return;
    totalBytes -= existing.bytes;
    entries.delete(file);
  }

  function evictIfNeeded(incomingBytes) {
    while (entries.size && totalBytes + incomingBytes > maxTotalBytes) {
      const oldestKey = entries.keys().next().value;
      remove(oldestKey);
    }
  }

  return {
    maxEntryBytes,
    has(file) {
      return entries.has(file);
    },
    get(file, statKey) {
      const entry = entries.get(file);
      if (!entry) return null;
      if (entry.statKey !== statKey) {
        remove(file);
        return null;
      }
      entries.delete(file);
      entries.set(file, entry);
      return entry;
    },
    put(file, statKey, { rawBuf = null, gzBuf = null, etagRaw = null, etagGz = null } = {}) {
      const prev = entries.get(file);
      const same = Boolean(prev && prev.statKey === statKey);
      const nextRaw = rawBuf || (same ? prev.rawBuf : null);
      const nextGz = gzBuf || (same ? prev.gzBuf : null);
      const nextEtagRaw = etagRaw || (same ? prev.etagRaw : `W/"${statKey}"`);
      const nextEtagGz = etagGz || (same ? prev.etagGz : `W/"${statKey}-gz"`);
      const nextBytes = (nextRaw ? nextRaw.length : 0) + (nextGz ? nextGz.length : 0);
      if (nextBytes > maxTotalBytes || (nextRaw && nextRaw.length > maxEntryBytes)) return;
      if (prev) remove(file);
      evictIfNeeded(nextBytes);
      entries.set(file, { statKey, rawBuf: nextRaw, gzBuf: nextGz, etagRaw: nextEtagRaw, etagGz: nextEtagGz, bytes: nextBytes });
      totalBytes += nextBytes;
    },
    recordHit() { hits += 1; },
    recordMiss() { misses += 1; },
    clear() { entries.clear(); totalBytes = 0; },
    stats() { return { entries: entries.size, bytes: totalBytes, hits, misses }; },
  };
}

function createChunkCollector(chunks) {
  return new Transform({
    transform(chunk, _encoding, callback) {
      chunks.push(chunk);
      callback(null, chunk);
    },
  });
}

function staticMetaFor(req, pathname, ext, stat) {
  const headers = {
    ...BASE_SECURITY_HEADERS,
    "Cache-Control": "no-store",
    "Content-Type": MIME[ext] || "application/octet-stream",
  };
  if (ext === ".html") {
    headers["Content-Security-Policy"] = HTML_CONTENT_SECURITY_POLICY;
  }
  let gzip = false;
  let tag = null;
  const statKey = `${stat.dev}-${stat.ino}-${stat.size}-${stat.mtimeNs}-${stat.ctimeNs}`;
  const isUiAsset = !pathname.startsWith("/api/") && UI_ASSET_EXT_RE.test(ext);
  if (isUiAsset) {
    if (stat.size >= STATIC_GZIP_MIN_BYTES && STATIC_COMPRESSIBLE_EXTS.has(ext)) {
      headers.Vary = "Accept-Encoding";
      gzip = acceptsGzip(req);
    }
    // Always revalidate UI code. File identity and change time also detect
    // same-size replacements that preserve the original modification time.
    tag = `"${statKey}${gzip ? "-gz" : ""}"`;
    headers.ETag = "W/" + tag;
    headers["Cache-Control"] = "private, no-cache";
  }
  return { headers, gzip, tag, statKey, isUiAsset };
}

function etagMatches(req, tag) {
  if (!tag) return false;
  return String(req.headers["if-none-match"] || "").split(",")
    .some(value => value.trim() === "*" || value.trim().replace(/^W\//, "") === tag);
}

async function servePublicFile(req, res, publicDir, pathname, staticCache = null) {
  const file = safePublicPath(publicDir, pathname);
  if (!file) return send(res, 404, "not found");
  const ext = path.extname(file).toLowerCase();

  // Only pay the pre-open stat syscall when the request can actually short-circuit
  // via 304 revalidation or an in-memory cache hit. Cold uncached requests go
  // straight to open()+fstat(), cutting one stat syscall per asset on startup.
  const canShortCircuit = Boolean(req.headers["if-none-match"]) || Boolean(staticCache && staticCache.has(file));
  if (canShortCircuit) {
    let fastStat;
    try {
      fastStat = await fs.promises.stat(file, { bigint: true });
    } catch (error) {
      if (["ENOENT", "ENOTDIR", "EISDIR"].includes(error.code)) return send(res, 404, "not found");
      throw error;
    }
    if (!fastStat.isFile()) return send(res, 404, "not found");

    const fastMeta = staticMetaFor(req, pathname, ext, fastStat);
    if (etagMatches(req, fastMeta.tag)) {
      res.writeHead(304, fastMeta.headers);
      return res.end();
    }

    if (staticCache && fastMeta.isUiAsset && fastStat.size <= BigInt(staticCache.maxEntryBytes)) {
      const cached = staticCache.get(file, fastMeta.statKey);
      if (cached) {
        if (fastMeta.gzip) {
          let gzBuf = cached.gzBuf;
          if (!gzBuf && cached.rawBuf) {
            gzBuf = await gzipBuffer(cached.rawBuf, { level: STATIC_GZIP_LEVEL });
            staticCache.put(file, fastMeta.statKey, { gzBuf });
          }
          if (gzBuf) {
            staticCache.recordHit();
            res.writeHead(200, { ...fastMeta.headers, "Content-Encoding": "gzip", "Content-Length": gzBuf.length });
            return res.end(gzBuf);
          }
        } else if (cached.rawBuf) {
          staticCache.recordHit();
          res.writeHead(200, { ...fastMeta.headers, "Content-Length": cached.rawBuf.length });
          return res.end(cached.rawBuf);
        }
      }
    }
  }

  let handle;
  try {
    handle = await fs.promises.open(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0));
  } catch (error) {
    if (["ENOENT", "ENOTDIR", "EISDIR"].includes(error.code)) return send(res, 404, "not found");
    throw error;
  }
  try {
    const stat = await handle.stat({ bigint: true });
    if (!stat.isFile()) return send(res, 404, "not found");
    const { headers, gzip, tag, statKey, isUiAsset } = staticMetaFor(req, pathname, ext, stat);
    if (etagMatches(req, tag)) {
      res.writeHead(304, headers);
      return res.end();
    }
    if (staticCache && isUiAsset) staticCache.recordMiss();
    const cacheable = Boolean(staticCache && isUiAsset && stat.size <= BigInt(staticCache.maxEntryBytes));
    // Small styles and scripts (<= 64 KB) fit in one read + optional async buffer
    // gzip, avoiding multi-stream pipeline setup overhead on cold startup while
    // keeping streaming backpressure + truncation abort for larger assets.
    if (stat.size <= 65536n) {
      const bytes = Buffer.alloc(Number(stat.size));
      const { bytesRead } = bytes.length ? await handle.read(bytes, 0, bytes.length, 0) : { bytesRead: 0 };
      if (bytesRead === bytes.length) {
        if (gzip) {
          const gzBuf = await gzipBuffer(bytes, { level: STATIC_GZIP_LEVEL });
          if (cacheable) staticCache.put(file, statKey, { rawBuf: bytes, gzBuf });
          res.writeHead(200, { ...headers, "Content-Encoding": "gzip", "Content-Length": gzBuf.length });
          return res.end(gzBuf);
        }
        if (cacheable) staticCache.put(file, statKey, { rawBuf: bytes });
        res.writeHead(200, { ...headers, "Content-Length": bytesRead });
        return res.end(bytes);
      }
    }
    const source = handle.createReadStream({ start: 0, end: Number(stat.size) - 1 });
    let truncated = false;
    source.once("end", () => {
      // A concurrent truncation must terminate the transfer, including gzip,
      // before a client can mark the partial response complete and cache it.
      if (BigInt(source.bytesRead) !== stat.size) {
        truncated = true;
        res.destroy(new Error("Static file changed during transfer"));
      }
    });
    if (gzip) {
      res.writeHead(200, { ...headers, "Content-Encoding": "gzip" });
      if (cacheable) {
        const rawChunks = [];
        const gzChunks = [];
        await pipeline(source, createChunkCollector(rawChunks), createGzip({ level: STATIC_GZIP_LEVEL }), createChunkCollector(gzChunks), res);
        if (!truncated && BigInt(source.bytesRead) === stat.size) {
          staticCache.put(file, statKey, { rawBuf: Buffer.concat(rawChunks), gzBuf: Buffer.concat(gzChunks) });
        }
      } else {
        await pipeline(source, createGzip({ level: STATIC_GZIP_LEVEL }), res);
      }
    } else {
      res.writeHead(200, { ...headers, "Content-Length": String(stat.size) });
      if (cacheable) {
        const rawChunks = [];
        await pipeline(source, createChunkCollector(rawChunks), res);
        if (!truncated && BigInt(source.bytesRead) === stat.size) {
          staticCache.put(file, statKey, { rawBuf: Buffer.concat(rawChunks) });
        }
      } else {
        await pipeline(source, res);
      }
    }
  } catch (error) {
    if (!res.headersSent && !res.destroyed) throw error;
    res.destroy(error);
  } finally {
    await handle.close();
  }
}

function sendExtraFromBody(body) {
  const extra = {};
  if (!body || typeof body !== "object") return extra;
  if (body.memberId !== undefined) extra.memberId = body.memberId;
  if (isAsyncFlag(body.async)) {
    if (body.groupMembers !== undefined) extra.groupMembers = body.groupMembers;
    if (body.groupDefaultMemberId !== undefined) extra.groupDefaultMemberId = body.groupDefaultMemberId;
    if (body.groupBroadcast === true) extra.groupBroadcast = true;
    if (typeof body.allowAutoMention === "boolean") extra.allowAutoMention = body.allowAutoMention;
  }
  if (Array.isArray(body.attachments)) extra.attachments = body.attachments;
  if (body.engine != null) extra.engine = body.engine;
  if (body.model !== undefined) extra.model = body.model;
  if (body.effort !== undefined) extra.effort = body.effort;
  if (body.sourceConnectionId !== undefined) extra.sourceConnectionId = body.sourceConnectionId;
  if (body.sourceConnectionRevision !== undefined) extra.sourceConnectionRevision = body.sourceConnectionRevision;
  if (body.accountConnectionId !== undefined) extra.accountConnectionId = body.accountConnectionId;
  if (body.executionMode != null) extra.executionMode = body.executionMode;
  if (body.references !== undefined) extra.references = body.references;
  if (body.keepDraft != null) extra.keepDraft = Boolean(body.keepDraft);
  if (body.clientRequestId != null) extra.clientRequestId = String(body.clientRequestId);
  if (body.expectedBindingSwitchSeq !== undefined) extra.expectedBindingSwitchSeq = body.expectedBindingSwitchSeq;
  // The composer sends the turn's skill and MCP selection on the message itself.
  if (body.skillNames !== undefined) extra.skillNames = body.skillNames;
  if (body.mcpServerNames !== undefined) extra.mcpServerNames = body.mcpServerNames;
  if (body.sshHostIds !== undefined) extra.sshHostIds = body.sshHostIds;
  if (body.collaborationMode !== undefined) extra.collaborationMode = body.collaborationMode;
  return extra;
}

// Optional remote optimistic guard, checked synchronously immediately before
// dispatch. Stream text/revisions can change without invalidating the same turn.
function assertSessionTarget(relay, sessionId, body) {
  if (!body || (!Object.hasOwn(body, "expectedAgentMessageId") && !Object.hasOwn(body, "expectedEngine"))) return;
  const reject = (statusCode, message) => { throw Object.assign(new Error(message), { statusCode }); };
  if (Object.hasOwn(body, "expectedAgentMessageId") && body.expectedAgentMessageId !== null
      && (typeof body.expectedAgentMessageId !== "string" || !body.expectedAgentMessageId || body.expectedAgentMessageId.length > 160)) reject(400, "任务校验标识无效");
  if (Object.hasOwn(body, "expectedEngine") && (typeof body.expectedEngine !== "string" || !body.expectedEngine || body.expectedEngine.length > 80)) reject(400, "引擎校验标识无效");
  const session = relay.getSession(sessionId);
  const latest = [...(session.messages || [])].reverse().find(message => message.role === "agent");
  if (Object.hasOwn(body, "expectedAgentMessageId") && body.expectedAgentMessageId !== (latest?.id || null)) reject(409, "任务已切换，请刷新后重新操作");
  if (Object.hasOwn(body, "expectedEngine") && body.expectedEngine !== session.engine) reject(409, "引擎已切换，请刷新后重新操作");
}

// A turn generation does not cover the team definition or member overrides.
// Keep this check and patchSession in the same synchronous dispatch.
function assertMemberModelTarget(relay, sessionId, body) {
  const guard = body.expectedMemberModel;
  const object = v => v && typeof v === "object" && !Array.isArray(v);
  const reject = (statusCode, message) => { throw Object.assign(new Error(message), { statusCode }); };
  const keys = object(body.memberModels) ? Object.keys(body.memberModels) : [];
  const mid = keys[0], spec = body.memberModels?.[mid];
  if (!object(guard) || Object.keys(body).length !== 2 || keys.length !== 1 || !/^m_[a-z0-9]{6,24}$/.test(mid)
      || !object(spec) || Object.keys(spec).some(key => !["model", "effort"].includes(key))
      || typeof spec.model !== "string" || !spec.model.trim() || spec.model.length > 200
      || (spec.effort != null && (typeof spec.effort !== "string" || !spec.effort.trim() || spec.effort.length > 80))
      || !Number.isSafeInteger(guard.expectedRev) || !Number.isSafeInteger(guard.spaceRevision)
      || typeof guard.spaceId !== "string" || !guard.spaceId.startsWith("sp_")) reject(400, "invalid_member_guard");
  const session = relay.getSession(sessionId);
  const state = relay.store.state;
  const space = state.spaces?.[guard.spaceId];
  const member = space?.members?.find(m => m.id === mid);
  if (session.archived || session.parentSessionId || session.groupLane || session.workflowId || session.managedOrigin
      || (session.memberId && session.memberId !== mid) || session.spaceId !== guard.spaceId
      || !member || member.engine !== guard.engine) reject(403, "invalid_member_target");
  if (space.revision !== guard.spaceRevision || (session.rev ?? 0) !== guard.expectedRev
      || remoteSessionSummary(session).generation !== guard.generation) reject(409, "stale_member_target");
  const laneId = session.groupLanes?.[mid];
  if (laneId) {
    const lane = state.sessions[laneId];
    if (!lane || lane.id !== laneId || lane.parentSessionId !== sessionId || lane.groupLane?.parentSessionId !== sessionId
        || lane.groupLane.memberId !== mid || lane.memberId !== mid || lane.spaceId !== session.spaceId
        || lane.project !== session.project || lane.engine !== member.engine) reject(409, "stale_member_lane");
  }
}

function isAsyncFlag(value) {
  return value === true || value === "true" || value === 1 || value === "1";
}

function requireModelCalls(relay) {
  if (relay && relay.noModelCalls) {
    const err = new Error("已禁用模型调用（--no-model-calls）");
    err.statusCode = 403;
    throw err;
  }
}

function attachmentScope(res, signal) {
  return { signal, onClose(release) {
    if (res.destroyed || res.writableEnded) release();
    else res.once("close", release);
  } };
}

async function prepareMetadataForResponse(res, prepare, {preparationOnly = true, commits = false} = {}) {
  const controller = new AbortController();
  const cancelledError = () => preparationOnly ? preparationCancelled() : Object.assign(
    new Error("连接已关闭，任务是否受理及执行结果待核对"), {statusCode: 503, code: "SUBMISSION_RESULT_UNKNOWN"});
  const remaining = preparationOnly ? checkSubmissionWindow(res) : null;
  let rejectCancelled;
  const cancellation = new Promise((resolve, reject) => { rejectCancelled = reject; });
  const onClose = () => {
    if (!res.writableEnded) {
      controller.abort();
      rejectCancelled(cancelledError());
    }
  };
  const deadline = preparationOnly ? setTimeout(() => {
    const error = preparationTimeout();
    rejectCancelled(error);
    controller.abort(error);
  }, Math.ceil(remaining)) : null;
  deadline?.unref?.();
  const observable = res instanceof EventEmitter;
  if (observable) res.on("close", onClose);
  if (res.destroyed && !res.writableEnded) onClose();
  try {
    const result = await Promise.race([Promise.resolve().then(() => {
      if (controller.signal.aborted) throw cancelledError();
      return prepare(controller.signal);
    }), cancellation]);
    if (controller.signal.aborted) throw cancelledError();
    // Some preparations perform their own final guard and then commit. Do
    // not retroactively reject an accepted task after synchronous persistence.
    if (preparationOnly && !commits) checkSubmissionWindow(res);
    return result;
  } finally {clearTimeout(deadline); if (observable) res.removeListener("close", onClose);}
}

// A single response can involve model, image, host and attachment checks.
// Reserve the last 10 s of the client's 60 s for durable admission and reply.
const submissionDeadlines = new WeakMap();
const preparationCancelled = () => Object.assign(new Error("提交准备已取消，未接收任务"),
  { statusCode: 409, code: "SUBMISSION_PREPARATION_CANCELLED" });
const preparationTimeout = () => Object.assign(new Error("提交前的配置核对超时，未接收任务；草稿和附件已保留"),
  { statusCode: 408, code: "SUBMISSION_PREPARATION_TIMEOUT" });
function checkSubmissionWindow(res) {
  // close and timer events can be pending behind synchronous file validation.
  if (res.destroyed || res.writableEnded || res.socket?.destroyed) throw preparationCancelled();
  const now = performance.now();
  if (!submissionDeadlines.has(res)) submissionDeadlines.set(res, now + 50000);
  const remaining = submissionDeadlines.get(res) - now;
  if (remaining <= 0) throw preparationTimeout();
  return remaining;
}

function disposition(kind, filename) {
  const raw = String(filename || "download").replace(/[\r\n"]/g, "_");
  let ascii = raw.replace(/[^\x20-\x7E]/g, "_").replace(/[\\/]/g, "_").replace(/_+/g, "_");
  const stem = ascii.replace(/\.[^.]+$/, "");
  if (!/[A-Za-z0-9]/.test(stem)) {
    const ext = (raw.match(/(\.[A-Za-z0-9]{1,8})$/) || [])[1] || "";
    ascii = `download${ext}`;
  }
  const encoded = encodeURIComponent(raw).replace(/[!'()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

async function handleServiceRoutes(req, res, url, method, pathname, relay, openStream) {
  const contextRecompute = pathname.match(/^\/api\/sessions\/([^/]+)\/context-usage\/recompute$/);
  if (contextRecompute) {
    const peer = String(req.socket.remoteAddress || "").replace(/^::ffff:/, ""), host = hostParts(req.headers.host);
    if (!isLocalHostname(peer) || Number(host.port) !== req.socket.localPort || req.headers.origin !== `http://${req.headers.host}`
        || req.headers["sec-fetch-site"] && !["same-origin", "none"].includes(req.headers["sec-fetch-site"])) { sendJson(res, 403, {error: "same_origin_required"}); return true; }
    if (method !== "POST") { send(res, 405, "method not allowed", {Allow: "POST"}); return true; }
    if (url.search) { sendJson(res, 400, {error: "invalid_query"}); return true; }
    const body = await readJson(req, 1024);
    if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length) { sendJson(res, 400, {error: "invalid_body"}); return true; }
    let id;
    try {id = decodeURIComponent(contextRecompute[1]);} catch (_) {sendJson(res, 400, {error: "invalid_session_id"}); return true;}
    if (!/^[a-zA-Z0-9_-]{1,160}$/.test(id)) {sendJson(res, 400, {error: "invalid_session_id"}); return true;}
    sendJson(res, 200, await relay.recomputePiContextUsage(id)); return true;
  }
  if (pathname === "/api/pi/context-policy") {
    const peer = String(req.socket.remoteAddress || "").replace(/^::ffff:/, ""), host = hostParts(req.headers.host);
    if (!isLocalHostname(peer) || Number(host.port) !== req.socket.localPort || req.headers.origin && req.headers.origin !== `http://${req.headers.host}`
        || req.headers["sec-fetch-site"] && !["same-origin", "none"].includes(req.headers["sec-fetch-site"])) { sendJson(res, 403, { error: "same_origin_required" }); return true; }
    if (method !== "GET") { send(res, 405, "method not allowed", { Allow: "GET" }); return true; }
    if (url.search) { sendJson(res, 400, { error: "invalid_query" }); return true; }
    sendJson(res, 200, relay.getPiContextPolicy()); return true;
  }
  if (method === "GET" && pathname === "/api/settings") {
    sendJson(res, 200, relay.getSettings());
    return true;
  }
  if (pathname === "/api/web-tools/configuration") {
    const peer = String(req.socket.remoteAddress || "").replace(/^::ffff:/, ""), host = hostParts(req.headers.host);
    if (!isLocalHostname(peer) || Number(host.port) !== req.socket.localPort || req.headers.origin && req.headers.origin !== `http://${req.headers.host}`
        || req.headers["sec-fetch-site"] && !["same-origin", "none"].includes(req.headers["sec-fetch-site"])) { sendJson(res, 403, { error: "same_origin_required" }); return true; }
    if (method !== "GET") { send(res, 405, "method not allowed", { Allow: "GET" }); return true; }
    if (url.search) { sendJson(res, 400, { error: "invalid_query" }); return true; }
    sendJson(res, 200, relay.webToolConfigurationSummary()); return true;
  }
  if (method === "PATCH" && pathname === "/api/settings") {
    const body = await readJson(req);
    const hasAgyOAuthToggle = Boolean(body && Object.prototype.hasOwnProperty.call(body, "antigravityOAuthExperimentalEnabled"));
    if (body && (Object.prototype.hasOwnProperty.call(body, "piContextPolicy")
      || hasAgyOAuthToggle
      || Object.values(body.agentDefaults || {}).some(row => row && (Object.hasOwn(row, "autoCompactTokens") || Object.hasOwn(row, "autoCompactRatio"))))) {
      const peer = String(req.socket.remoteAddress || "").replace(/^::ffff:/, ""), host = hostParts(req.headers.host);
      if (!isLocalHostname(peer) || Number(host.port) !== req.socket.localPort || req.headers.origin !== `http://${req.headers.host}` || url.search
          || req.headers["sec-fetch-site"] && !["same-origin", "none"].includes(req.headers["sec-fetch-site"])) { sendJson(res, 403, { error: "same_origin_required" }); return true; }
    }
    if (hasAgyOAuthToggle && typeof body.antigravityOAuthExperimentalEnabled !== "boolean") {
      sendJson(res, 400, { error: "antigravityOAuthExperimentalEnabled 必须是布尔值" });
      return true;
    }
    if (body && Object.prototype.hasOwnProperty.call(body, "confirmExternalFileOpen") && typeof body.confirmExternalFileOpen !== "boolean") {
      sendJson(res, 400, { error: "confirmExternalFileOpen 必须是布尔值" });
      return true;
    }
    if (body && Object.prototype.hasOwnProperty.call(body, "autoCheckReleaseUpdates") && typeof body.autoCheckReleaseUpdates !== "boolean") {
      sendJson(res, 400, { error: "autoCheckReleaseUpdates 必须是布尔值" });
      return true;
    }
    if (body && Object.prototype.hasOwnProperty.call(body, "dismissedReleaseTag")) {
      const rawTag = body.dismissedReleaseTag;
      if (typeof rawTag !== "string" || rawTag.trim().length > 40 || !RELEASE_TAG_RE.test(rawTag.trim())) {
        sendJson(res, 400, { error: "dismissedReleaseTag 必须是有效的版本标签或空字符串" });
        return true;
      }
    }
    if (body && Object.prototype.hasOwnProperty.call(body, "intelligentUiMode") && !isValidIntelligentUiMode(body.intelligentUiMode)) {
      sendJson(res, 400, { error: "intelligentUiMode 必须是 auto、on_demand 或 plain" });
      return true;
    }
    const updated = relay.patchSettings(body);
    if (hasAgyOAuthToggle && updated?.antigravityOAuthExperimentalEnabled !== true) {
      relay.antigravityAccounts?.cancelAllOAuthFlows?.();
    }
    sendJson(res, 200, updated);
    return true;
  }

  if (method === "GET" && pathname === "/api/connections") {
    sendJson(res, 200, await relay.listConnections({
      force: url.searchParams.get("refresh") === "1" || url.searchParams.get("force") === "1",
      allowLocalAuth: url.searchParams.get("auth") === "1",
    }));
    return true;
  }
  const connOne = pathname.match(/^\/api\/connections\/([^/]+)$/);
  if (method === "PUT" && connOne) {
    const body = await readJson(req);
    sendJson(res, 200, relay.putConnection(decodeURIComponent(connOne[1]), body));
    return true;
  }
  const connCheck = pathname.match(/^\/api\/connections\/([^/]+)\/check$/);
  if (method === "POST" && connCheck) {
    const body = await readJson(req);
    sendJson(res, 200, await relay.checkConnection(decodeURIComponent(connCheck[1]), body));
    return true;
  }
  if (method === "GET" && pathname === "/api/harnesses") {
    sendJson(res, 200, await relay.listHarnesses({
      force: url.searchParams.get("refresh") === "1" || url.searchParams.get("force") === "1",
      allowLocalAuth: url.searchParams.get("auth") === "1",
    }));
    return true;
  }
  const harnessInstall = pathname.match(/^\/api\/harnesses\/([^/]+)\/install$/);
  if (method === "POST" && harnessInstall) {
    const body = await readJson(req);
    if (!body || typeof body !== "object" || Array.isArray(body)
      || Object.keys(body).some(key => key !== "cleanupOnly")
      || (Object.prototype.hasOwnProperty.call(body, "cleanupOnly") && typeof body.cleanupOnly !== "boolean")) {
      const err = new Error("安装请求参数无效");
      err.statusCode = 400;
      throw err;
    }
    const id = decodeURIComponent(harnessInstall[1]);
    if (body.cleanupOnly === true) {
      if (typeof relay.cleanupHarnessInstall !== "function") {
        const err = new Error("当前服务不支持安装清理校验");
        err.statusCode = 501;
        throw err;
      }
      sendJson(res, 200, await relay.cleanupHarnessInstall(id));
      return true;
    }
    sendJson(res, 200, await relay.installHarness(id));
    return true;
  }

  const engineModels = pathname.match(/^\/api\/engines\/([^/]+)\/models$/);
  if (method === "GET" && engineModels) {
    const project = url.searchParams.get("project") || undefined;
    const sourceConnectionId = url.searchParams.get("sourceConnectionId") || undefined;
    sendJson(res, 200, await relay.getEngineModels(decodeURIComponent(engineModels[1]), { project, sourceConnectionId }));
    return true;
  }
  const engineModelsDiscover = pathname.match(/^\/api\/engines\/([^/]+)\/models\/discover$/);
  if (method === "POST" && engineModelsDiscover) {
    const peer = String(req.socket.remoteAddress || "").replace(/^::ffff:/, "");
    if (!["127.0.0.1", "::1"].includes(peer) || req.headers.origin !== `http://${req.headers.host}`) {
      sendJson(res, 403, { error: "forbidden_origin" });
      return true;
    }
    const body = await readJson(req);
    if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some(key => key !== "project")) {
      const err = new Error("目录自动发现只接受项目参数");
      err.statusCode = 400;
      throw err;
    }
    sendJson(res, 200, await relay.discoverModels(decodeURIComponent(engineModelsDiscover[1]), { project: body.project }));
    return true;
  }
  const engineModelsRefresh = pathname.match(/^\/api\/engines\/([^/]+)\/models\/refresh$/);
  if (method === "POST" && engineModelsRefresh) {
    const body = String(req.headers["content-type"] || "").includes("application/json") ? await readJson(req) : {};
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      const err = new Error("请求体必须是对象");
      err.statusCode = 400;
      throw err;
    }
    const project = Object.prototype.hasOwnProperty.call(body, "project") ? body.project
      : url.searchParams.get("project") || undefined;
    sendJson(res, 200, await relay.refreshModels(decodeURIComponent(engineModelsRefresh[1]), { project }));
    return true;
  }

  if (method === "GET" && pathname === "/api/projects") {
    sendJson(res, 200, relay.listProjects());
    return true;
  }
  if (method === "POST" && pathname === "/api/projects") {
    const body = await readJson(req);
    sendJson(res, 201, relay.createProject(body));
    return true;
  }
  const projectOne = pathname.match(/^\/api\/projects\/([^/]+)$/);
  if (method === "PATCH" && projectOne) {
    const body = await readJson(req);
    sendJson(res, 200, relay.patchProject(decodeURIComponent(projectOne[1]), body));
    return true;
  }

  if (method === "GET" && pathname === "/api/spaces") {
    sendJson(res, 200, relay.listSpaces());
    return true;
  }
  if (method === "POST" && pathname === "/api/spaces") {
    sendJson(res, 201, relay.createSpace(await readJson(req)));
    return true;
  }
  if (method === "POST" && pathname === "/api/spaces/reorder") {
    sendJson(res, 200, relay.reorderSpaces(await readJson(req)));
    return true;
  }
  const spaceOne = pathname.match(/^\/api\/spaces\/([^/]+)$/);
  if (spaceOne) {
    const id = decodeURIComponent(spaceOne[1]);
    if (method === "PATCH") {
      sendJson(res, 200, relay.patchSpace(id, await readJson(req)));
      return true;
    }
    if (method === "DELETE") {
      sendJson(res, 200, relay.deleteSpace(id));
      return true;
    }
  }

  if (method === "GET" && pathname === "/api/prompts") {
    sendJson(res, 200, relay.listPrompts(url.searchParams));
    return true;
  }
  if (method === "POST" && pathname === "/api/prompts") {
    const body = await readJson(req);
    sendJson(res, 201, relay.createPrompt(body));
    return true;
  }
  const promptOne = pathname.match(/^\/api\/prompts\/([^/]+)$/);
  if (promptOne) {
    const id = decodeURIComponent(promptOne[1]);
    if (method === "PATCH") {
      const body = await readJson(req);
      sendJson(res, 200, relay.patchPrompt(id, body));
      return true;
    }
    if (method === "DELETE") {
      sendJson(res, 200, relay.deletePrompt(id));
      return true;
    }
  }

  if (method === "GET" && pathname === "/api/environment") {
    sendJson(res, 200, relay.getEnvironment());
    return true;
  }
  if (method === "GET" && pathname === "/api/environment/proxy") {
    const force = url.searchParams.get("force") === "1";
    sendJson(res, 200, await relay.getSystemProxy({ force }));
    return true;
  }

  if (method === "GET" && pathname === "/api/skills/scan") {
    sendJson(res, 200, relay.scanSkills());
    return true;
  }
  if (method === "DELETE" && pathname === "/api/skills") {
    const body = await readJson(req);
    sendJson(res, 200, relay.deleteSkill(body));
    return true;
  }
  if (method === "GET" && pathname === "/api/skills/imported") {
    sendJson(res, 200, relay.listImportedSkills());
    return true;
  }
  if (method === "POST" && pathname === "/api/skills/import") {
    const body = await readJson(req);
    sendJson(res, 200, relay.importSkill(body));
    return true;
  }
  if (method === "POST" && pathname === "/api/skills/prune") {
    const body = await readJson(req);
    sendJson(res, 200, relay.pruneSkill(body));
    return true;
  }
  const skillImportedOne = pathname.match(/^\/api\/skills\/imported\/([^/]+)$/);
  if (method === "DELETE" && skillImportedOne) {
    sendJson(res, 200, relay.unimportSkill(decodeURIComponent(skillImportedOne[1])));
    return true;
  }
  if (method === "POST" && pathname === "/api/system/browse-folder") {
    if (String(req.headers["content-type"] || "").includes("application/json")) {
      await readJson(req).catch(() => ({}));
    }
    sendJson(res, 200, await relay.browseFolder());
    return true;
  }
  if (method === "GET" && pathname === "/api/cli/version-check") {
    sendJson(res, 200, { rows: await relay.checkCliUpdates({ force: url.searchParams.get("force") === "1" }) });
    return true;
  }
  if (method === "POST" && pathname === "/api/cli/update") {
    const body = await readJson(req);
    if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some(key => key !== "id" && key !== "cleanupOnly")
        || (Object.prototype.hasOwnProperty.call(body, "cleanupOnly") && body.cleanupOnly !== true)
        || typeof body.id !== "string" || !/^[a-z][a-z0-9-]{0,40}$/.test(body.id)) {
      sendJson(res, 400, { error: "invalid_cli_update_fields" }); return true;
    }
    sendJson(res, 200, await relay.updateCli(body.id, body.cleanupOnly === true ? { cleanupOnly: true } : undefined));
    return true;
  }
  if (method === "GET" && pathname === "/api/cli/update-status") {
    sendJson(res, 200, relay.cliUpdateStatus(url.searchParams.get("id")));
    return true;
  }
  if (method === "POST" && pathname === "/api/cli/login") {
    const body = await readJson(req);
    sendJson(res, 200, await relay.loginCli(body && body.id));
    return true;
  }

  if (method === "GET" && pathname === "/api/mcp/detect") {
    sendJson(res, 200, relay.detectMcp());
    return true;
  }
  if (method === "GET" && pathname === "/api/mcp") {
    sendJson(res, 200, relay.listMcp());
    return true;
  }
  if (method === "POST" && pathname === "/api/mcp") {
    const body = await readJson(req);
    sendJson(res, 200, relay.upsertMcp(body));
    return true;
  }
  if (method === "POST" && pathname === "/api/mcp/import") {
    const body = await readJson(req);
    sendJson(res, 200, relay.importMcp(body));
    return true;
  }
  const mcpOne = pathname.match(/^\/api\/mcp\/([^/]+)$/);
  if (method === "DELETE" && mcpOne) {
    sendJson(res, 200, relay.removeMcp(decodeURIComponent(mcpOne[1])));
    return true;
  }

  if (method === "GET" && pathname === "/api/usage") {
    const result = relay.getUsageAsync ? await relay.getUsageAsync(url.searchParams, () => res.destroyed)
      : relay.getUsage(url.searchParams);
    if (!res.destroyed) sendJson(res, 200, result);
    return true;
  }
  if (method === "GET" && pathname === "/api/quota") {
    if (typeof relay.getAccountQuota !== "function") {
      sendJson(res, 501, { error: "账户配额接口不可用" });
      return true;
    }
    sendJson(res, 200, await relay.getAccountQuota(url.searchParams));
    return true;
  }
  if (method === "POST" && pathname === "/api/quota/reset-credit") {
    if (typeof relay.consumeAccountResetCredit !== "function") {
      sendJson(res, 501, { error: "配额重置接口不可用" });
      return true;
    }
    const body = await readJson(req);
    sendJson(res, 200, await relay.consumeAccountResetCredit(body));
    return true;
  }

  if (method === "GET" && pathname === "/api/sessions/search") {
    if (!isSameOriginWrite(req)) { sendJson(res, 403, { error: "same_origin_required" }); return true; }
    const controller = new AbortController();
    const abort = () => controller.abort();
    req.once("aborted", abort);
    res.once("close", abort);
    try {
      if (req.aborted || res.destroyed) return true;
      const result = await searchSessions(relay, url.searchParams, { signal: controller.signal });
      if (!controller.signal.aborted && !res.destroyed) sendJson(res, 200, result);
    } finally {
      req.off("aborted", abort);
      res.off("close", abort);
    }
    return true;
  }

  if (method === "GET" && pathname === "/api/sessions") {
    const result = relay.listSessions(url.searchParams);
    if (!url.search && needsSessionSummaries(relay.store, result.sessions)) {
      sendJson(res, 200, { sessions: result.sessions.map(localSessionSummary),
        summaryOnly: true, fullUrl: "/api/sessions?full=1" });
      return true;
    }
    // light=1: the page polls this list every few seconds and already holds
    // the sessions. A session's content only changes together with its rev,
    // so the poll gets ids and revisions and then fetches the few sessions
    // whose revision it does not hold. Still a GET: polling must stay a read.
    if (url.searchParams.get("light") === "1" && url.searchParams.get("summary") !== "remote") {
      sendJson(res, 200, { sessions: result.sessions.map(lightSession),
        ...(url.searchParams.get("summary") === "local" ? { summaries: result.sessions.map(localSessionSummary) } : {}) });
      return true;
    }
    sendJson(res, 200, url.searchParams.get("summary") === "remote" ? {sessions: result.sessions.map(remoteSessionSummary)} : result);
    return true;
  }

  if (method === "GET" && pathname === "/api/tasks") {
    const filter = {
      sessionId: url.searchParams.get("sessionId") || undefined,
      status: url.searchParams.get("status") || undefined,
      workflowId: url.searchParams.get("workflowId") || undefined,
    };
    const limits = url.searchParams.getAll("limit");
    if (limits.length) {
      if (limits.length !== 1 || !/^[1-9]\d{0,2}$/.test(limits[0]) || Number(limits[0]) > 500) {
        sendJson(res, 400, { code: "INVALID_TASK_LIMIT", error: "limit 必须是 1 至 500 之间的整数" });
        return true;
      }
      filter.limit = Number(limits[0]);
    }
    const knownVersion = url.searchParams.get("knownVersion") || "";
    const wantDelta = url.searchParams.get("delta") === "1";
    const tasksObj = relay.store?.state?.tasks;
    const version = tasksCollectionVersion(tasksObj, filter);
    if (knownVersion && version && knownVersion === version) {
      sendJson(res, 200, { unchanged: true, version });
      return true;
    }
    if (wantDelta && knownVersion && version && tasksObj && !filter.sessionId && !filter.status && !filter.workflowId && !filter.limit) {
      const ring = taskCollectionRings.get(tasksObj);
      const baseSnap = ring && ring.find((entry) => entry.version === knownVersion);
      const curSnap = ring && ring.find((entry) => entry.version === version);
      if (baseSnap && curSnap) {
        const prevMap = baseSnap.hashes;
        const curMap = curSnap.hashes;
        const changedIds = [];
        const removedIds = [];
        for (const [id, hash] of curMap) {
          if (prevMap.get(id) !== hash) changedIds.push(id);
        }
        for (const id of prevMap.keys()) {
          if (!curMap.has(id)) removedIds.push(id);
        }
        if (changedIds.length * 2 < curMap.size) {
          const idSet = new Set(changedIds);
          const sub = changedIds.length ? relay.listTasks({ ids: idSet }) : { tasks: [] };
          const rawUpserts = Array.isArray(sub?.tasks) ? sub.tasks : [];
          const upserts = rawUpserts.length <= idSet.size ? rawUpserts : rawUpserts.filter((t) => t && idSet.has(t.id));
          sendJson(res, 200, { delta: true, baseVersion: knownVersion, version, upserts, removedIds });
          return true;
        }
      }
    }
    let total;
    if (filter.limit) filter.onTotal = count => { total = count; };
    let payload = relay.listTasks(filter);
    if (filter.limit) {
      total ??= payload.tasks.length;
      payload = { ...payload, tasks: payload.tasks.slice(-filter.limit), total, truncated: total > filter.limit };
    }
    sendJson(res, 200, version && payload && typeof payload === "object" ? { ...payload, version } : payload);
    return true;
  }
  if (method === "POST" && pathname === "/api/tasks") {
    const body = await readJson(req);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      const err = new Error("请求体必须是对象");
      err.statusCode = 400;
      throw err;
    }
    requireModelCalls(relay);
    if (relay.isSwitchExecutionActive?.(body.sessionId)) {
      const err = new Error("当前对话正在切换模型，请等待切换完成后再发送");
      err.statusCode = 409;
      err.code = "SWITCH_IN_PROGRESS";
      throw err;
    }
    const taskSwitchSeqBefore = relay.store?.state?.sessions?.[body.sessionId]?.bindingSwitchSeq || 0;
    if (body.expectedBindingSwitchSeq != null && (!Number.isSafeInteger(body.expectedBindingSwitchSeq) || body.expectedBindingSwitchSeq !== taskSwitchSeqBefore)) {
      const err = new Error("提交期间会话执行绑定已切换，请以当前绑定重新发送");
      err.statusCode = 409;
      err.code = "BINDING_SWITCHED_DURING_PREPARATION";
      throw err;
    }
    captureSubmittedDraft(relay.store?.state?.sessions?.[body.sessionId], body);
    if (relay.healLegacyNativeHistoryBinding) await prepareMetadataForResponse(res,
      () => relay.healLegacyNativeHistoryBinding(body.sessionId, body.engine));
    let prepared = typeof relay.preparePiModelMetadata === "function"
      ? await prepareMetadataForResponse(res, signal => relay.preparePiModelMetadata(body.sessionId, body, {signal})) : body;
    relay.assertPiMetadataIntake?.(prepared);
    if (relay.prepareImageInput) prepared = await prepareMetadataForResponse(res, signal => relay.prepareImageInput(body.sessionId, prepared, {signal}));
    if (relay.prepareSshSubmission) prepared = await prepareMetadataForResponse(res, () => relay.prepareSshSubmission(body.sessionId, prepared));
    if (relay.prepareGroupCapabilities && (prepared.skillNames?.length || prepared.mcpServerNames?.length)) {
      await prepareMetadataForResponse(res, () => relay.prepareGroupCapabilities(body.sessionId, prepared));
    }
    if (typeof relay.prepareAttachmentBuffers === "function") {
      prepared = await prepareMetadataForResponse(res, signal => relay.prepareAttachmentBuffers(body.sessionId, prepared, attachmentScope(res, signal)));
    }
    if (relay.isSwitchExecutionActive?.(body.sessionId)) {
      const err = new Error("当前对话正在切换模型，请等待切换完成后再发送");
      err.statusCode = 409;
      err.code = "SWITCH_IN_PROGRESS";
      throw err;
    }
    if ((relay.store?.state?.sessions?.[body.sessionId]?.bindingSwitchSeq || 0) !== taskSwitchSeqBefore) {
      const err = new Error("准备发送期间会话执行绑定已切换，请以当前绑定重新发送");
      err.statusCode = 409;
      err.code = "BINDING_SWITCHED_DURING_PREPARATION";
      throw err;
    }
    checkSubmissionWindow(res);
    sendJson(res, 202, { task: relay.enqueueTask({ ...prepared, clearDraft: !body.keepDraft }) });
    return true;
  }
  const taskEvents = pathname.match(/^\/api\/tasks\/([^/]+)\/events$/);
  if (method === "GET" && taskEvents) {
    const id = decodeURIComponent(taskEvents[1]);
    const initial = relay.getTaskEvent(id);
    openStream(req, res, "task", initial, sink => relay.subscribeTask(id, sink));
    return true;
  }
  const taskCancel = pathname.match(/^\/api\/tasks\/([^/]+)\/cancel$/);
  const taskRecall = pathname.match(/^\/api\/tasks\/([^/]+)\/recall$/);
  if (method === "POST" && taskRecall) {
    const taskId = decodeURIComponent(taskRecall[1]);
    const body = await readJson(req);
    const recalled = typeof relay.recallQueuedTaskAsync === "function"
      ? await relay.recallQueuedTaskAsync(taskId, body)
      : relay.recallQueuedTask(taskId, body);
    sendJson(res, 200, recalled);
    return true;
  }
  if (method === "POST" && taskCancel) {
    await readJson(req);
    sendJson(res, 200, await relay.cancelTask(decodeURIComponent(taskCancel[1])));
    return true;
  }
  const taskSteer = pathname.match(/^\/api\/tasks\/([^/]+)\/steer$/);
  if (method === "POST" && taskSteer) {
    const body = await readJson(req);
    sendJson(res, 200, await relay.steerQueuedTask(decodeURIComponent(taskSteer[1]), body));
    return true;
  }
  const taskSteerResolve = pathname.match(/^\/api\/tasks\/([^/]+)\/steer\/resolve$/);
  if (method === "POST" && taskSteerResolve) {
    sendJson(res, 200, relay.resolveQueuedSteer(decodeURIComponent(taskSteerResolve[1]), await readJson(req)));
    return true;
  }
  const taskPrioritize = pathname.match(/^\/api\/tasks\/([^/]+)\/prioritize$/);
  if (method === "POST" && taskPrioritize) {
    sendJson(res, 200, relay.prioritizeQueuedTask(decodeURIComponent(taskPrioritize[1]), await readJson(req)));
    return true;
  }
  const taskPreempt = pathname.match(/^\/api\/tasks\/([^/]+)\/preempt$/);
  if (method === "POST" && taskPreempt) {
    await readJson(req);
    sendJson(res, 200, await relay.preemptQueuedTask(decodeURIComponent(taskPreempt[1])));
    return true;
  }
  const taskGuide = pathname.match(/^\/api\/tasks\/([^/]+)\/guide$/);
  if (method === "POST" && taskGuide) {
    await readJson(req);
    sendJson(res, 200, await relay.guideQueuedTask(decodeURIComponent(taskGuide[1])));
    return true;
  }
  const taskQueued = pathname.match(/^\/api\/tasks\/([^/]+)\/queued$/);
  if (method === "PATCH" && taskQueued) {
    sendJson(res, 200, relay.editQueuedTask(decodeURIComponent(taskQueued[1]), await readJson(req)));
    return true;
  }
  const sessionQueueOrder = pathname.match(/^\/api\/sessions\/([^/]+)\/queue$/);
  if (method === "PUT" && sessionQueueOrder) {
    sendJson(res, 200, relay.reorderSessionQueue(decodeURIComponent(sessionQueueOrder[1]), await readJson(req)));
    return true;
  }
  const taskResume = pathname.match(/^\/api\/tasks\/([^/]+)\/resume$/);
  if (method === "POST" && taskResume) {
    let body = await readJson(req);
    requireModelCalls(relay);
    if (relay.prepareResumeImageInput) body = await prepareMetadataForResponse(res,
      signal => relay.prepareResumeImageInput(decodeURIComponent(taskResume[1]), body, {signal}));
    checkSubmissionWindow(res);
    sendJson(res, 202, { task: relay.resumeTask(decodeURIComponent(taskResume[1]), body) });
    return true;
  }
  const taskOne = pathname.match(/^\/api\/tasks\/([^/]+)$/);
  if (method === "GET" && taskOne) {
    sendJson(res, 200, relay.getTask(decodeURIComponent(taskOne[1])));
    return true;
  }
  const taskRevertPreview = pathname.match(/^\/api\/tasks\/([^/]+)\/revert\/preview$/);
  if (method === "GET" && taskRevertPreview) {
    sendJson(res, 200, await relay.previewTaskRevert(decodeURIComponent(taskRevertPreview[1])));
    return true;
  }
  const taskRevert = pathname.match(/^\/api\/tasks\/([^/]+)\/revert$/);
  if (method === "POST" && taskRevert) {
    if (String(req.headers["content-type"] || "").includes("application/json")) await readJson(req);
    sendJson(res, 200, await relay.revertTask(decodeURIComponent(taskRevert[1])));
    return true;
  }

  const artifactContent = pathname.match(/^\/api\/artifacts\/([^/]+)\/content$/);
  if (method === "GET" && artifactContent) {
    const { rec, buf, raw } = relay.readArtifactContent(decodeURIComponent(artifactContent[1]));
    const download = url.searchParams.get("download") === "1";
    const image = rec.kind === "image" && /^image\/(png|jpeg|webp)$/.test(rec.mime || "");
    const type = download
      ? (raw.mime || rec.mime || "application/octet-stream")
      : (image ? rec.mime : "text/plain; charset=utf-8");
    res.writeHead(200, {
      ...BASE_SECURITY_HEADERS,
      "Content-Type": type,
      "Content-Length": buf.length,
      "Cache-Control": "no-store",
      "Content-Disposition": download ? disposition("attachment", rec.name) : "inline",
    });
    res.end(buf);
    return true;
  }
  const artifactOne = pathname.match(/^\/api\/artifacts\/([^/]+)$/);
  if (method === "GET" && artifactOne) {
    sendJson(res, 200, relay.getArtifact(decodeURIComponent(artifactOne[1])));
    return true;
  }

  if (method === "GET" && pathname === "/api/workflows") {
    const knownVersion = url.searchParams.get("knownVersion") || "";
    const version = workflowsCollectionVersion(relay.store?.state?.workflows, url.searchParams.get("sessionId") || undefined);
    if (knownVersion && version && knownVersion === version) {
      sendJson(res, 200, { unchanged: true, version });
      return true;
    }
    const payload = relay.listWorkflows(url.searchParams);
    sendJson(res, 200, version && payload && typeof payload === "object" ? { ...payload, version } : payload);
    return true;
  }
  if (method === "POST" && pathname === "/api/workflows") {
    const body = await readJson(req);
    if (body?.autoStart) requireModelCalls(relay);
    let prepared = body?.autoStart && typeof relay.prepareWorkflowPiMetadata === "function"
      ? await prepareMetadataForResponse(res, signal => relay.prepareWorkflowPiMetadata(body, {signal, action: "create"})) : body;
    relay.assertPiMetadataIntake?.(prepared);
    if (relay.prepareWorkflowImageInput) prepared = await prepareMetadataForResponse(res,
      signal => relay.prepareWorkflowImageInput(prepared, { ...attachmentScope(res, signal), action: "create" }));
    if (relay.prepareWorkflowCapabilities) await prepareMetadataForResponse(res,
      signal => relay.prepareWorkflowCapabilities(prepared, { action: "create", signal }));
    if (relay.prepareSshSubmission) prepared = await prepareMetadataForResponse(res, () => relay.prepareSshSubmission(body.sessionId, prepared, true));
    checkSubmissionWindow(res);
    sendJson(res, 201, relay.createWorkflow(prepared));
    return true;
  }
  const wfAction = pathname.match(/^\/api\/workflows\/([^/]+)\/(start|pause|resume|cancel)$/);
  if (method === "POST" && wfAction) {
    let body = await readJson(req);
    const id = decodeURIComponent(wfAction[1]);
    const action = wfAction[2];
    if (action === "start" || action === "resume") requireModelCalls(relay);
    if ((action === "start" || action === "resume") && typeof relay.prepareWorkflowPiMetadata === "function") {
      const prepared = await prepareMetadataForResponse(res, signal => relay.prepareWorkflowPiMetadata(relay.getWorkflow(id), {signal, action}));
      relay.assertPiMetadataIntake?.(prepared);
    }
    if ((action === "start" || action === "resume") && relay.prepareWorkflowImageInput) {
      const prepared = await prepareMetadataForResponse(res,
        signal => relay.prepareWorkflowImageInput(relay.getWorkflow(id), { ...attachmentScope(res, signal), action }));
      for (const key of Reflect.ownKeys(prepared).filter(key => typeof key === "symbol")) body[key] = prepared[key];
    }
    if ((action === "start" || action === "resume") && relay.prepareWorkflowCapabilities) await prepareMetadataForResponse(res,
      signal => relay.prepareWorkflowCapabilities(body, { action, id, signal }));
    if (action === "start" || action === "resume") checkSubmissionWindow(res);
    let result;
    if (action === "start") result = relay.startWorkflow(id, body);
    else if (action === "pause") result = relay.pauseWorkflow(id);
    else if (action === "resume") result = relay.resumeWorkflow(id, body);
    else result = relay.cancelWorkflow(id);
    sendJson(res, 200, { workflow: result });
    return true;
  }
  const wfOne = pathname.match(/^\/api\/workflows\/([^/]+)$/);
  if (method === "GET" && wfOne) {
    sendJson(res, 200, relay.getWorkflow(decodeURIComponent(wfOne[1])));
    return true;
  }
  const wfSteps = pathname.match(/^\/api\/workflows\/([^/]+)\/steps$/);
  if (method === "POST" && wfSteps) {
    const body = await readJson(req);
    const id = decodeURIComponent(wfSteps[1]);
    if (relay.prepareWorkflowCapabilities) await prepareMetadataForResponse(res,
      signal => relay.prepareWorkflowCapabilities(body, { action: "insert", id, signal }));
    sendJson(res, 200, { workflow: relay.insertWorkflowStep(id, body) });
    return true;
  }
  const wfStepSkip = pathname.match(/^\/api\/workflows\/([^/]+)\/steps\/([^/]+)\/skip$/);
  if (method === "POST" && wfStepSkip) {
    if (String(req.headers["content-type"] || "").includes("application/json")) await readJson(req);
    sendJson(res, 200, {
      workflow: relay.skipWorkflowStep(decodeURIComponent(wfStepSkip[1]), decodeURIComponent(wfStepSkip[2])),
    });
    return true;
  }
  const wfStepOne = pathname.match(/^\/api\/workflows\/([^/]+)\/steps\/([^/]+)$/);
  if (wfStepOne && (method === "PATCH" || method === "DELETE")) {
    const id = decodeURIComponent(wfStepOne[1]);
    const index = decodeURIComponent(wfStepOne[2]);
    if (method === "PATCH") {
      const body = await readJson(req);
      if (relay.prepareWorkflowCapabilities) await prepareMetadataForResponse(res,
        signal => relay.prepareWorkflowCapabilities(body, { action: "patch", id, index, signal }));
      sendJson(res, 200, { workflow: relay.patchWorkflowStep(id, index, body) });
    } else {
      sendJson(res, 200, { workflow: relay.deleteWorkflowStep(id, index) });
    }
    return true;
  }

  if (pathname === "/api/schedules" || pathname.startsWith("/api/schedules/")) {
    if (typeof relay.listSchedules !== "function") {
      sendJson(res, 501, { error: "定时任务服务不可用" });
      return true;
    }
    if (method === "GET" && pathname === "/api/schedules") {
      sendJson(res, 200, relay.listSchedules());
      return true;
    }
    if (method === "GET" && pathname === "/api/schedules/system-status") {
      sendJson(res, 200, typeof relay.getScheduleSystemStatus === "function" ? relay.getScheduleSystemStatus() : { supported: false, enabled: false, registeredCount: 0 });
      return true;
    }
    if (method === "POST" && pathname === "/api/schedules/system-sync") {
      if (String(req.headers["content-type"] || "").includes("application/json")) await readJson(req);
      sendJson(res, 200, typeof relay.syncSystemSchedules === "function" ? relay.syncSystemSchedules() : { ok: false, supported: false });
      return true;
    }
    if (method === "POST" && pathname === "/api/schedules/system-uninstall") {
      if (String(req.headers["content-type"] || "").includes("application/json")) await readJson(req);
      sendJson(res, 200, typeof relay.uninstallSystemSchedules === "function" ? relay.uninstallSystemSchedules() : { ok: true, supported: false });
      return true;
    }
    if (method === "POST" && pathname === "/api/schedules") {
      const body = await readJson(req);
      sendJson(res, 201, relay.createSchedule(body));
      return true;
    }
    const scheduleRun = pathname.match(/^\/api\/schedules\/([^/]+)\/run$/);
    if (method === "POST" && scheduleRun) {
      let body = null;
      if (String(req.headers["content-type"] || "").includes("application/json")) body = await readJson(req);
      sendJson(res, 202, relay.runSchedule(decodeURIComponent(scheduleRun[1]), body || undefined));
      return true;
    }
    const scheduleOne = pathname.match(/^\/api\/schedules\/([^/]+)$/);
    if (scheduleOne) {
      const id = decodeURIComponent(scheduleOne[1]);
      if (method === "GET") {
        sendJson(res, 200, relay.getSchedule(id));
        return true;
      }
      if (method === "PATCH") {
        const body = await readJson(req);
        sendJson(res, 200, relay.patchSchedule(id, body));
        return true;
      }
      if (method === "DELETE") {
        sendJson(res, 200, relay.deleteSchedule(id));
        return true;
      }
    }
  }

  if (method === "GET" && pathname === "/api/git") {
    if (typeof relay.getGitInfo !== "function") {
      sendJson(res, 501, { error: "Git 信息接口不可用" });
      return true;
    }
    sendJson(res, 200, await relay.getGitInfo(url.searchParams.get("path")));
    return true;
  }

  const sessionExport = pathname.match(/^\/api\/sessions\/([^/]+)\/export$/);
  if (method === "GET" && sessionExport) {
    const exported = relay.exportSession(decodeURIComponent(sessionExport[1]), url.searchParams.get("format") || "json");
    send(res, 200, exported.body, {
      "Content-Type": exported.contentType,
      "Content-Disposition": disposition("attachment", exported.filename),
    });
    return true;
  }
  const sessionWorkflows = pathname.match(/^\/api\/sessions\/([^/]+)\/workflows$/);
  if (method === "GET" && sessionWorkflows) {
    sendJson(res, 200, relay.listSessionWorkflows(decodeURIComponent(sessionWorkflows[1])));
    return true;
  }
  const sessionTasks = pathname.match(/^\/api\/sessions\/([^/]+)\/tasks$/);
  if (method === "POST" && sessionTasks) {
    const sessionId = decodeURIComponent(sessionTasks[1]);
    // Capture the session's binding sequence BEFORE reading the request body so
    // a slow/in-flight HTTP request that started before a model switch cannot
    // overwrite the confirmed new binding once its JSON finishes arriving.
    const sessionTaskSwitchSeqBefore = relay.store?.state?.sessions?.[sessionId]?.bindingSwitchSeq || 0;
    const body = await readJson(req);
    requireModelCalls(relay);
    if (relay.isSwitchExecutionActive?.(sessionId)) {
      const err = new Error("当前对话正在切换模型，请等待切换完成后再发送");
      err.statusCode = 409;
      err.code = "SWITCH_IN_PROGRESS";
      throw err;
    }
    const seqAfterRead = relay.store?.state?.sessions?.[sessionId]?.bindingSwitchSeq || 0;
    if (seqAfterRead !== sessionTaskSwitchSeqBefore
      || (body && body.expectedBindingSwitchSeq != null && (!Number.isSafeInteger(body.expectedBindingSwitchSeq) || body.expectedBindingSwitchSeq !== seqAfterRead))) {
      const err = new Error("提交期间会话执行绑定已切换，请以当前绑定重新发送");
      err.statusCode = 409;
      err.code = "BINDING_SWITCHED_DURING_PREPARATION";
      throw err;
    }
    captureSubmittedDraft(relay.store?.state?.sessions?.[sessionId], body);
    if (relay.healLegacyNativeHistoryBinding) await prepareMetadataForResponse(res,
      () => relay.healLegacyNativeHistoryBinding(sessionId, body && body.engine));
    let prepared = typeof relay.preparePiModelMetadata === "function"
      ? await prepareMetadataForResponse(res, signal => relay.preparePiModelMetadata(sessionId, body, {signal})) : body;
    relay.assertPiMetadataIntake?.(prepared);
    if (relay.prepareImageInput) prepared = await prepareMetadataForResponse(res, signal => relay.prepareImageInput(sessionId, prepared, {signal}));
    if (relay.prepareSshSubmission) prepared = await prepareMetadataForResponse(res, () => relay.prepareSshSubmission(sessionId, prepared));
    if (relay.prepareGroupCapabilities && (prepared.skillNames?.length || prepared.mcpServerNames?.length)) {
      await prepareMetadataForResponse(res, () => relay.prepareGroupCapabilities(sessionId, prepared));
    }
    if (typeof relay.prepareAttachmentBuffers === "function") {
      prepared = await prepareMetadataForResponse(res, signal => relay.prepareAttachmentBuffers(sessionId, prepared, attachmentScope(res, signal)));
    }
    if (relay.isSwitchExecutionActive?.(sessionId)) {
      const err = new Error("当前对话正在切换模型，请等待切换完成后再发送");
      err.statusCode = 409;
      err.code = "SWITCH_IN_PROGRESS";
      throw err;
    }
    if ((relay.store?.state?.sessions?.[sessionId]?.bindingSwitchSeq || 0) !== sessionTaskSwitchSeqBefore) {
      const err = new Error("准备发送期间会话执行绑定已切换，请以当前绑定重新发送");
      err.statusCode = 409;
      err.code = "BINDING_SWITCHED_DURING_PREPARATION";
      throw err;
    }
    checkSubmissionWindow(res);
    const task = relay.enqueueTask({ ...prepared, sessionId, clearDraft: !body.keepDraft });
    sendJson(res, 202, { task });
    return true;
  }
  const sessionRefs = pathname.match(/^\/api\/sessions\/([^/]+)\/references$/);
  if (method === "POST" && sessionRefs) {
    const body = await readJson(req);
    sendJson(res, 201, relay.addReference(decodeURIComponent(sessionRefs[1]), body));
    return true;
  }
  const sessionArtZip = pathname.match(/^\/api\/sessions\/([^/]+)\/artifacts\/download$/);
  if (method === "GET" && sessionArtZip) {
    const zip = relay.downloadSessionArtifacts(decodeURIComponent(sessionArtZip[1]));
    res.writeHead(200, {
      ...BASE_SECURITY_HEADERS,
      "Content-Type": zip.contentType,
      "Content-Length": zip.body.length,
      "Cache-Control": "no-store",
      "Content-Disposition": disposition("attachment", zip.filename),
    });
    res.end(zip.body);
    return true;
  }
  const sessionArts = pathname.match(/^\/api\/sessions\/([^/]+)\/artifacts$/);
  if (method === "GET" && sessionArts) {
    sendJson(res, 200, relay.listArtifacts(decodeURIComponent(sessionArts[1])));
    return true;
  }
  const sessionFiles = pathname.match(/^\/api\/sessions\/([^/]+)\/project-files$/);
  if (method === "GET" && sessionFiles) {
    sendJson(res, 200, relay.listSessionProjectFiles(decodeURIComponent(sessionFiles[1]), url.searchParams));
    return true;
  }
  const sessionReset = pathname.match(/^\/api\/sessions\/([^/]+)\/reset$/);
  if (method === "POST" && sessionReset) {
    if (String(req.headers["content-type"] || "").includes("application/json")) await readJson(req);
    sendJson(res, 201, relay.resetSession(decodeURIComponent(sessionReset[1])));
    return true;
  }
  const sessionFork = pathname.match(/^\/api\/sessions\/([^/]+)\/fork$/);
  if (method === "POST" && sessionFork) {
    const hasContentType = Boolean(req.headers["content-type"]);
    const body = hasContentType ? await readJson(req, 16384) : {};
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      const err = new Error("分叉请求参数无效");
      err.statusCode = 400;
      throw err;
    }
    sendJson(res, 201, relay.forkSession(decodeURIComponent(sessionFork[1]), body));
    return true;
  }
  const sessionDelete = pathname.match(/^\/api\/sessions\/([^/]+)$/);
  if (method === "DELETE" && sessionDelete) {
    sendJson(res, 200, await relay.deleteSessionContents(decodeURIComponent(sessionDelete[1])));
    return true;
  }
  const sessionCompact = pathname.match(/^\/api\/sessions\/([^/]+)\/context\/compact$/);
  if (method === "POST" && sessionCompact) {
    const body = await readJson(req);
    sendJson(res, 200, await relay.compactSessionContext(decodeURIComponent(sessionCompact[1]), body));
    return true;
  }
  const sessionRecoverNative = pathname.match(/^\/api\/sessions\/([^/]+)\/recover-native$/);
  if (method === "POST" && sessionRecoverNative) {
    if (typeof relay.recoverNativeSession !== "function") {
      sendJson(res, 501, { error: "原生会话恢复接口不可用" });
      return true;
    }
    const body = await readJson(req);
    sendJson(res, 200, await relay.recoverNativeSession(decodeURIComponent(sessionRecoverNative[1]), body));
    return true;
  }

  return false;
}

function createAppServer(options) {
  const opts = options || {};
  const relay = opts.relay;
  const publicDir = opts.publicDir;
  const port = opts.port;
  const authToken = typeof opts.authToken === "string" && opts.authToken.trim() ? opts.authToken.trim() : null;
  const noModelCalls = Boolean(opts.noModelCalls);
  const appUpdater = opts.appUpdater || null;
  const staticCache = createStaticFileCache(opts.staticCache);
  const streams = createEventStreams();
  const bootstrapCodes = new Map();
  function pruneBootstrapCodes(now = Date.now()) {
    for (const [code, expiresAt] of bootstrapCodes.entries()) {
      if (expiresAt <= now) bootstrapCodes.delete(code);
    }
  }
  function issueAuthBootstrapCode(nextPath = "/") {
    if (!authToken) return null;
    const now = Date.now();
    pruneBootstrapCodes(now);
    while (bootstrapCodes.size >= AUTH_BOOTSTRAP_MAX_CODES) {
      const oldest = bootstrapCodes.keys().next().value;
      bootstrapCodes.delete(oldest);
    }
    const code = crypto.randomBytes(32).toString("hex");
    const expiresAt = now + AUTH_BOOTSTRAP_TTL_MS;
    bootstrapCodes.set(code, expiresAt);
    const safeNext = safeBootstrapNext(nextPath);
    const query = safeNext === "/"
      ? `code=${encodeURIComponent(code)}`
      : `code=${encodeURIComponent(code)}&next=${encodeURIComponent(safeNext)}`;
    return { code, path: `${AUTH_BOOTSTRAP_PATH}?${query}`, expiresAt };
  }
  function consumeAuthBootstrapCode(candidate) {
    if (typeof candidate !== "string" || !/^[a-f0-9]{64}$/.test(candidate)) return false;
    const now = Date.now();
    pruneBootstrapCodes(now);
    const expiresAt = bootstrapCodes.get(candidate);
    if (!expiresAt) return false;
    bootstrapCodes.delete(candidate);
    return expiresAt > now;
  }
  function isAuthorizedRequest(req) {
    if (!authToken) return true;
    const headerToken = req && req.headers ? req.headers["x-huixin-token"] : "";
    if (typeof headerToken === "string" && tokensMatch(headerToken.trim(), authToken)) return true;
    const cookieToken = readCookie(req, AUTH_COOKIE_NAME);
    if (cookieToken && tokensMatch(cookieToken, authToken)) return true;
    return false;
  }
  function resolveListenPort(req) {
    const addr = server.address();
    if (addr && typeof addr === "object" && Number(addr.port) > 0) return addr.port;
    const localPort = req && req.socket && Number(req.socket.localPort);
    if (localPort > 0) return localPort;
    return Number(port) > 0 ? Number(port) : 0;
  }
  // HTTP and WebSocket share the same per-server ASR service, even when
  // the first voice request is an upgrade without a preceding config read.
  let voice;
  function getVoice() {
    return voice ||= require("./voice-http").createVoiceHttp({
      relay, options: opts.voiceOptions, noModelCalls, port: () => server.address()?.port,
      isAllowedRequest, isSameOriginWrite, isLocalHostname, sendJson, readJson,
    });
  }
  let extensionsHost = opts.extensionsHost || null;
  function getExtensionsHost() {
    if (extensionsHost) return extensionsHost;
    extensionsHost = createExtensionsHost({
      workspaceRoot: publicDir ? path.resolve(publicDir, "..") : path.resolve(__dirname, "../.."),
      dataDir: relay?.store?.dataDir,
      ...(opts.extensionsOptions || {}),
    });
    return extensionsHost;
  }
  let releaseChecker = opts.releaseChecker || null;
  function getReleaseChecker() {
    if (releaseChecker) return releaseChecker;
    releaseChecker = createReleaseChecker({
      currentVersion: opts.currentVersion || APP_PACKAGE_VERSION,
      ...(opts.releaseCheckOptions || {}),
    });
    return releaseChecker;
  }
  function resolveStorageContext() {
    const dataDir = relay?.store?.dataDir ? path.resolve(relay.store.dataDir) : null;
    const currentDataRoot = dataDir
      ? (path.basename(dataDir).toLowerCase() === "data" ? path.dirname(dataDir) : dataDir)
      : null;
    const localAppData = opts.storageLocalAppData || defaultAppDataDirectory();
    const configPath = opts.storageConfigPath || storageConfigPath(localAppData);
    const defaultDataRoot = opts.defaultDataRoot || defaultStandaloneDataRoot(localAppData);
    const appRoot = opts.appRoot || (publicDir ? path.resolve(publicDir, "..") : path.resolve(__dirname, "../.."));
    return { dataDir, currentDataRoot, configPath, defaultDataRoot, appRoot };
  }
  if (relay && !relay._backendServices) attachBackendServices(relay, opts.services || {});
  if (relay && typeof relay === "object") {
    relay._getExtensionsHost = getExtensionsHost;
    if (opts.marketOptions) relay._marketOptions = opts.marketOptions;
  }
  let fallbackMarket = null;
  let fallbackWatcher = null;
  function getFallbackMarket() {
    return fallbackMarket ||= createPluginMarket(opts.marketOptions || {});
  }
  function getFallbackWatcher() {
    return fallbackWatcher ||= createLibraryWatcher({
      relay,
      options: () => ({ ...(opts.services || {}), ...(relay?._libraryOptions || {}) }),
      minIntervalMs: opts.libraryWatchMinIntervalMs ?? 10000,
    });
  }
  function fallbackMarketOptions() {
    return {
      ...(relay?._libraryOptions?.libraryHome ? { libraryHome: relay._libraryOptions.libraryHome } : {}),
      ...(opts.marketOptions || {}),
    };
  }
  function callMarketCatalog(params) {
    if (typeof relay?.getMarketCatalog === "function") return relay.getMarketCatalog(params);
    return getFallbackMarket().getCatalog({ ...params, relay, extensionsHost: getExtensionsHost(), options: fallbackMarketOptions() });
  }
  function callMarketInstall(params) {
    if (typeof relay?.installMarketItem === "function") return relay.installMarketItem(params);
    return getFallbackMarket().installItem({ ...params, relay, extensionsHost: getExtensionsHost(), options: fallbackMarketOptions() });
  }
  function callMarketUninstall(params) {
    if (typeof relay?.uninstallMarketItem === "function") return relay.uninstallMarketItem(params);
    return getFallbackMarket().uninstallItem({ ...params, relay, extensionsHost: getExtensionsHost(), options: fallbackMarketOptions() });
  }
  function callCheckLibraryChanges(params) {
    if (typeof relay?.checkLibraryChanges === "function") return relay.checkLibraryChanges(params);
    return getFallbackWatcher().checkForChanges(params);
  }
  if (relay?.antigravityAccounts && typeof relay.antigravityAccounts.setOAuthExperimentalResolver === "function") {
    relay.antigravityAccounts.setOAuthExperimentalResolver(() => Boolean(relay.getSettings?.()?.antigravityOAuthExperimentalEnabled === true));
  }

  let remoteControl = null;
  let lanControl = null;
  let remoteClosing = false;
  function currentRemoteControl(lan) {
    if (remoteClosing) {
      const error = new Error("remote_shutting_down"); error.statusCode = 503; throw error;
    }
    return lan ? lanControl : remoteControl;
  }
  async function getRemoteControl(lan = false) {
    const existing = currentRemoteControl(lan);
    if (existing) return existing;
    let createBridge = opts.remoteBridgeFactory;
    if (!createBridge) {
      // This path comes from the trusted server launch configuration, never an HTTP body.
      const bridgePath = publicDir && path.resolve(publicDir, "../remote/bridge.cjs");
      let exists = false;
      if (bridgePath) {
        try { await fs.promises.access(bridgePath); exists = true; } catch (_) {}
      }
      if (!exists) {
        const error = new Error("remote_not_installed"); error.statusCode = 503; throw error;
      }
      // A simultaneous request or shutdown may have won during fs.access.
      const concurrent = currentRemoteControl(lan);
      if (concurrent) return concurrent;
      createBridge = require(bridgePath).createBridge;
    }
    const dataDir = path.join(relay.store.dataDir, "remote-control");
    const common = {
      createBridge: config => createBridge(authToken ? {...config, localAuthToken: authToken} : config),
      localUrl: () => {
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("remote_local_unavailable");
        return `http://${address.address === "::1" ? "[::1]" : "127.0.0.1"}:${address.port}`;
      },
      getSession: id => relay.getSession(id),
      insecureLocalTest: opts.remoteInsecureLocalTest === true,
      pollMs: opts.remotePollMs,
    };
    if (lan) {
      const { createLanControl } = require("./remote-lan");
      lanControl = createLanControl({...common, dataDir: path.join(dataDir, "lan"), tls: opts.remoteLanTls,
        createRemoteServer: opts.remoteLanServerFactory || (publicDir
          ? config => require(path.resolve(publicDir, "../remote/server.cjs")).createRemoteServer(config) : undefined)});
      return lanControl;
    }
    const { createRemoteControl } = require("./remote-control");
    remoteControl = createRemoteControl({...common, dataDir, keyring: opts.remoteKeyring});
    return remoteControl;
  }

  const server = http.createServer(async (req, res) => {
    try {
      const livePort = resolveListenPort(req);
      if (!isAllowedRequest(req, livePort)) {
        send(res, 403, "forbidden host");
        return;
      }
      const url = new URL(req.url || "/", `http://127.0.0.1:${livePort}`);
      const pathname = url.pathname;
      const method = req.method || "GET";
      if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS" && !isSameOriginWrite(req)) {
        sendJson(res, 403, { error: "same_origin_required", code: "SAME_ORIGIN_REQUIRED" });
        return;
      }
      if (pathname === AUTH_BOOTSTRAP_PATH) {
        if (!authToken) {
          sendJson(res, 404, { error: "auth_bootstrap_disabled", code: "AUTH_BOOTSTRAP_DISABLED" });
          return;
        }
        const site = req.headers["sec-fetch-site"];
        if (site && site !== "same-origin" && site !== "none") {
          sendJson(res, 403, { error: "same_origin_required", code: "SAME_ORIGIN_REQUIRED" });
          return;
        }
        if (method === "GET") {
          const code = url.searchParams.get("code") || "";
          const headerToken = typeof req.headers["x-huixin-token"] === "string" ? req.headers["x-huixin-token"].trim() : "";
          const valid = (code && consumeAuthBootstrapCode(code)) || (headerToken && tokensMatch(headerToken, authToken));
          if (!valid) {
            sendJson(res, 403, { error: "invalid_auth_bootstrap", code: "AUTH_BOOTSTRAP_INVALID" });
            return;
          }
          const next = safeBootstrapNext(url.searchParams.get("next") || "/");
          res.writeHead(302, {
            ...BASE_SECURITY_HEADERS,
            "Cache-Control": "no-store",
            "Set-Cookie": authCookieHeader(authToken),
            "Location": next,
          });
          res.end();
          return;
        }
        if (method === "POST") {
          const headerToken = typeof req.headers["x-huixin-token"] === "string" ? req.headers["x-huixin-token"].trim() : "";
          if (!tokensMatch(headerToken, authToken)) {
            sendJson(res, 401, { error: "auth_required", code: "AUTH_REQUIRED" });
            return;
          }
          sendJsonBytes(res, 200, Buffer.from(`${JSON.stringify({ ok: true })}\n`, "utf8"), {
            "Set-Cookie": authCookieHeader(authToken),
          });
          return;
        }
        send(res, 405, "method not allowed", { Allow: "GET, POST" });
        return;
      }
      if (pathname === "/api/desktop/browser-bridge") {
        const peer = String(req.socket.remoteAddress || "").replace(/^::ffff:/, "");
        const token = req.headers["x-mh-browser-host"];
        if (method !== "POST" || url.search || peer !== "127.0.0.1" ||
            req.headers.host !== "127.0.0.1:" + server.address()?.port ||
            ["origin", "referer", "cookie", "sec-fetch-site"].some(h => Object.hasOwn(req.headers, h)) ||
            !/^application\/json\b/i.test(req.headers["content-type"] || "") ||
            !/^[a-f0-9]{64}$/.test(token || "")) {
          sendJson(res, 403, { error: "desktop_host_required" }); return;
        }
        if (!relay.managedBrowser?.desktop || remoteClosing) {
          sendJson(res, 503, { error: "desktop_bridge_unavailable" }); return;
        }
        const reply = await relay.managedBrowser.desktop.request(token, await readJson(req, 14 * 1024 * 1024), res);
        if (!res.destroyed) sendJson(res, 200, reply);
        return;
      }
      if (authToken && (pathname.startsWith("/api/") || pathname.startsWith("/ext/"))) {
        if (!isAuthorizedRequest(req)) {
          sendJson(res, 401, { error: "auth_required", code: "AUTH_REQUIRED" });
          return;
        }
      }
      if (isExtensionRoute(pathname)) {
        await serveExtensionRoute(req, res, url, getExtensionsHost(), {
          port: server.address()?.port,
          hostParts,
          isLocalHostname,
          sendJson,
          readJson,
        });
        return;
      }
      if (method === "GET" && !pathname.startsWith("/api/")) {
        await servePublicFile(req, res, publicDir, pathname, staticCache);
        return;
      }
      if (isWorkbenchRoute(pathname)) {
        await serveWorkbenchRoute(req, res, url, relay, { port: server.address()?.port, hostParts, isLocalHostname, sendJson, readJson });
        return;
      }
      if (isResourceRoute(pathname)) {
        await serveResourceRoute(req, res, url, relay, { port: server.address()?.port, hostParts, isLocalHostname, sendJson, readJson });
        return;
      }
      const attachmentDirectory = pathname.match(/^\/api\/sessions\/([^/]+)\/attachments$/);
      if (attachmentDirectory && method === "GET") {
        if (url.search) { sendJson(res, 400, { error: "invalid_query" }); return; }
        const sessionId = decodeURIComponent(attachmentDirectory[1]);
        relay.assertSessionContentAvailable?.(sessionId);
        sendJson(res, 200, relay.listSessionResourceAttachments(sessionId));
        return;
      }
      const recoveryRoute = pathname.match(/^\/api\/tasks\/([^/]+)\/revert\/recover$/);
      if (pathname === "/api/revert-recoveries" || recoveryRoute) {
        const site = req.headers["sec-fetch-site"];
        if (req.headers.origin && req.headers.origin !== `http://${req.headers.host}` || site && !["same-origin", "none"].includes(site)
          || recoveryRoute && req.headers.origin !== `http://${req.headers.host}`) { sendJson(res, 403, { error: "same_origin_required" }); return; }
        if (url.search) { sendJson(res, 400, { error: "invalid_query" }); return; }
        if (!recoveryRoute && method === "GET") { sendJson(res, 200, relay.getRevertRecoveries({ includeCorrupt: true })); return; }
        if (recoveryRoute && method === "POST") {
          const body = await readJson(req, 4096);
          if (!body || body.confirmedByUser !== true || Object.keys(body).some(key => !["recoveryId", "revision", "action", "confirmedByUser"].includes(key))) {
            sendJson(res, 400, { error: "恢复需要准确版本、操作与明确确认" }); return;
          }
          sendJson(res, 200, await relay.resolveTaskRevertRecovery(decodeURIComponent(recoveryRoute[1]), body)); return;
        }
        sendJson(res, 405, { error: "invalid_recovery_request" }); return;
      }
      const webCapabilityRoute = pathname.match(/^\/api\/sessions\/([^/]+)\/web-capabilities$/);
      if (webCapabilityRoute && method === "GET" && !url.search) {
        const id = decodeURIComponent(webCapabilityRoute[1]); relay.assertSessionContentAvailable?.(id);
        sendJson(res, 200, relay.webToolCapabilities(id)); return;
      }
      if (pathname === "/api/persistence" || pathname === "/api/persistence/retry") {
        if (url.search) { sendJson(res, 400, { error: "invalid_query" }); return; }
        if (pathname === "/api/persistence" && method === "GET") {
          sendJson(res, 200, relay.persistenceHealth?.() || { status: "healthy", writable: true }); return;
        }
        if (pathname.endsWith("/retry") && method === "POST" && req.headers.origin === `http://${req.headers.host}`) {
          const body = await readJson(req, 1024);
          if (!body || body.confirmedByUser !== true || Object.keys(body).some(key => key !== "confirmedByUser")) {
            sendJson(res, 400, { error: "请明确确认修复存储后重试保存" }); return;
          }
          relay.retryPersistence(); sendJson(res, 200, relay.persistenceHealth()); return;
        }
        sendJson(res, 405, { error: "invalid_persistence_request" }); return;
      }
      const safetyControl = method === "POST" && /^\/api\/(?:sessions\/[^/]+\/(?:stop|switch-execution\/cancel)|tasks\/[^/]+\/cancel|workflows\/[^/]+\/cancel|runtimes\/cleanup-temporary)$/.test(pathname);
      if (pathname.startsWith("/api/voice/")) {
        if (remoteClosing) { sendJson(res, 503, { ok: false, code: "VOICE_UNAVAILABLE", error: "语音服务不可用" }); return; }
        if (method !== "GET" && !["/api/voice/local/stop", "/api/voice/local/cancel"].includes(pathname)) relay.assertPersistenceWritable?.();
        await getVoice().handle(req, res, url);
        return;
      }
      if (!["GET", "HEAD", "OPTIONS"].includes(method) && !safetyControl) relay.assertPersistenceWritable?.();
      const nativeCommandRoute = pathname.match(/^\/api\/sessions\/([^/]+)\/commands$/);
      if (pathname === "/api/commands" || nativeCommandRoute) {
        const peer = String(req.socket.remoteAddress || "").replace(/^::ffff:/, ""), host = hostParts(req.headers.host);
        if (!isLocalHostname(peer) || Number(host.port) !== server.address()?.port
          || req.headers.origin && req.headers.origin !== `http://${req.headers.host}`
          || req.headers["sec-fetch-site"] && !["same-origin", "none"].includes(req.headers["sec-fetch-site"])
          || nativeCommandRoute && req.headers.origin !== `http://${req.headers.host}`) { sendJson(res, 403, { error: "same_origin_required", code: "COMMAND_ORIGIN_REQUIRED" }); return; }
        if (method !== (nativeCommandRoute ? "POST" : "GET")) { send(res, 405, "method not allowed"); return; }
        try {
          if (nativeCommandRoute) {
            if (url.search) { sendJson(res, 400, { error: "invalid_query", code: "COMMAND_INVALID" }); return; }
            sendJson(res, 200, await relay.executeNativeCommand(decodeURIComponent(nativeCommandRoute[1]), await readJson(req)));
          } else {
            const keys = [...url.searchParams.keys()];
            if (keys.some(key => !["engine", "sessionId", "project"].includes(key)) || new Set(keys).size !== keys.length) { sendJson(res, 400, { error: "invalid_query", code: "COMMAND_INVALID" }); return; }
            sendJson(res, 200, relay.listNativeCommands(Object.fromEntries(url.searchParams)));
          }
        } catch (err) { sendJson(res, err.statusCode || 500, { error: err.message || "原生命令失败", code: typeof err.code === "string" ? err.code : "COMMAND_FAILED" }); }
        return;
      }

      if (pathname === "/api/projects/default-workspace") {
        const peer = String(req.socket.remoteAddress || "").replace(/^::ffff:/, ""), host = hostParts(req.headers.host);
        const isRead = method === "GET";
        if (!isLocalHostname(peer) || Number(host.port) !== server.address()?.port
            || (isRead ? req.headers.origin && req.headers.origin !== `http://${req.headers.host}` : req.headers.origin !== `http://${req.headers.host}`)
            || req.headers["sec-fetch-site"] && !["same-origin", "none"].includes(req.headers["sec-fetch-site"])) { sendJson(res,403,{error:"same_origin_required"}); return; }
        if (method !== "POST" && !isRead) { send(res,405,"method not allowed",{Allow:"GET, POST"}); return; }
        if (url.search) { sendJson(res,400,{error:"invalid_query"}); return; }
        if (isRead) { res.setHeader("Cache-Control","no-store"); sendJson(res,200,relay.defaultWorkspaceInfo()); return; }
        require("./project-menu").emptyBody(await readJson(req,1024));
        sendJson(res,200,relay.ensureDefaultWorkspace()); return;
      }

      if (pathname === "/api/cli/update") {
        const peer = String(req.socket.remoteAddress || "").replace(/^::ffff:/, ""), host = hostParts(req.headers.host);
        if (!isLocalHostname(peer) || Number(host.port) !== server.address()?.port || req.headers.origin !== `http://${req.headers.host}`) {
          sendJson(res, 403, { error: "same_origin_required" }); return;
        }
        if (method !== "POST") { send(res, 405, "method not allowed", { Allow: "POST" }); return; }
        if (url.search) { sendJson(res, 400, { error: "invalid_query" }); return; }
      }

      const managedBrowser = pathname.match(/^\/api\/sessions\/([^/]+)\/browser(?:\/(action|frame))?$/);
      if (managedBrowser) {
        const peer = String(req.socket.remoteAddress || "").replace(/^::ffff:/, ""), host = hostParts(req.headers.host);
        if (!isLocalHostname(peer) || Number(host.port) !== server.address()?.port
          || req.headers.origin && req.headers.origin !== `http://${req.headers.host}`
          || req.headers["sec-fetch-site"] && !["same-origin", "none"].includes(req.headers["sec-fetch-site"])
          || method !== "GET" && req.headers.origin !== `http://${req.headers.host}`) {
          sendJson(res, 403, { error: "same_origin_required" }); return;
        }
        let id;
        try { id = decodeURIComponent(managedBrowser[1]); }
        catch (_) { sendJson(res, 400, { error: "invalid_session_id" }); return; }
        if (!/^[a-zA-Z0-9_-]{1,160}$/.test(id)) { sendJson(res, 400, { error: "invalid_session_id" }); return; }
        relay.assertSessionContentAvailable?.(id);
        const manager = relay.managedBrowser;
        if (!manager) { sendJson(res, 501, { error: "受管浏览器尚未接通" }); return; }
        const part = managedBrowser[2];
        if (!part && method === "GET" && !url.search) { sendJson(res, 200, manager.state(id)); return; }
        if (part === "action" && method === "POST" && !url.search) {
          const body = await readJson(req, 262144);
          if (body && !["enable", "navigate"].includes(body.op) && manager.state(id).status !== "closed"
            && (typeof body.expectedGeneration !== "string" || !body.expectedGeneration)) {
            sendJson(res, 400, { error: "页面操作需要准确的受管页面版本，请刷新页面状态" }); return;
          }
          if (body?.op === "navigate" && manager.state(id).enabled && !body.expectedGeneration) {
            sendJson(res, 400, { error: "当前页面已存在，请刷新状态后导航" }); return;
          }
          if (["click", "type", "hover", "select", "drag", "press", "scroll", "wait"].includes(body?.op) && (typeof body.expectedDocument !== "string" || !body.expectedDocument || body.expectedDocument.length > 200)) {
            sendJson(res, 400, { error: "元素操作需要准确的页面文档版本，请重新读取页面" }); return;
          }
          sendJson(res, 200, await manager.action(id, body)); return;
        }
        if (part === "frame" && method === "GET") {
          const keys = [...url.searchParams.keys()], generation = url.searchParams.get("generation");
          if (keys.some(key => !["generation", "rev"].includes(key)) || keys.length !== new Set(keys).size
            || !generation || generation.length > 200 || /[\x00-\x1f\x7f]/.test(generation)
            || url.searchParams.has("rev") && !/^\d{1,16}$/.test(url.searchParams.get("rev"))) {
            sendJson(res, 400, { error: "截图需要准确的受管页面版本" }); return;
          }
          const frame = await manager.frame(id, generation);
          if (frame?.mimeType !== "image/png" || typeof frame.data !== "string" || frame.data.length > 12 * 1024 * 1024) {
            sendJson(res, 502, { error: "受管浏览器没有返回有效的 PNG 画面" }); return;
          }
          const body = Buffer.from(frame.data, "base64");
          if (!body.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
            sendJson(res, 502, { error: "受管浏览器没有返回有效的 PNG 画面" }); return;
          }
          send(res, 200, body, { "Content-Type": "image/png", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
            "Cross-Origin-Resource-Policy": "same-origin", "Content-Security-Policy": "sandbox; default-src 'none'" }); return;
        }
        sendJson(res, method === "GET" || method === "POST" ? 400 : 405, { error: "invalid_browser_request" }); return;
      }

      const projectBrowse = pathname.match(/^\/api\/sessions\/([^/]+)\/(project-tree|file|git-diff)$/);
      if (projectBrowse) {
        const peer = String(req.socket.remoteAddress || "").replace(/^::ffff:/, ""), host = hostParts(req.headers.host);
        const fetchSite = req.headers["sec-fetch-site"];
        if (!isLocalHostname(peer) || Number(host.port) !== server.address()?.port || req.headers.origin && req.headers.origin !== `http://${req.headers.host}`
            || fetchSite && !["same-origin", "none"].includes(fetchSite)) {
          sendJson(res, 403, { error: "same_origin_required" }); return;
        }
        if (method !== "GET") { send(res, 405, "method not allowed", { Allow: "GET" }); return; }
        res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
        res.setHeader("X-Content-Type-Options", "nosniff");
        const allowed = projectBrowse[2] === "git-diff" ? ["scope", "baseRef", "path", "expectedHeadRevision", "expectedBaseRevision", "expectedWorkspaceRevision"]
          : projectBrowse[2] === "project-tree" ? ["path", "offset", "limit", "revision"] : ["path", "raw", "resolve", "videoRevision", "preview", "offset", "previewRevision"];
        const keys = [...url.searchParams.keys()];
        if (keys.some(key => !allowed.includes(key)) || keys.length !== new Set(keys).size
            || projectBrowse[2] === "file" && !validFileQuery(url.searchParams)
            || projectBrowse[2] === "file" && (!url.searchParams.has("path") || url.searchParams.has("raw") && url.searchParams.get("raw") !== "1" || url.searchParams.has("resolve") && url.searchParams.get("resolve") !== "basename")
            || projectBrowse[2] === "project-tree" && ["offset", "limit"].some(key => url.searchParams.has(key) && !/^\d{1,5}$/.test(url.searchParams.get(key)))
            || url.searchParams.has("revision") && !/^[a-f0-9]{64}$/.test(url.searchParams.get("revision"))) {
          sendJson(res, 400, { error: "invalid_project_file_query" }); return;
        }
        let id;
        try { id = decodeURIComponent(projectBrowse[1]); }
        catch (_) { sendJson(res, 400, { error: "invalid_session_id" }); return; }
        if (!/^[a-zA-Z0-9_-]{1,160}$/.test(id)) { sendJson(res, 400, { error: "invalid_session_id" }); return; }
        if (projectBrowse[2] === "project-tree") { sendJson(res, 200, relay.listSessionProjectTree(id, url.searchParams)); return; }
        if (projectBrowse[2] === "git-diff") { sendJson(res, 200, await relay.getSessionGitDiff(id, Object.fromEntries(url.searchParams))); return; }
        const file = await readPreviewFile(url.searchParams, () => relay.readSessionProjectFile(id, url.searchParams));
        if (url.searchParams.get("raw") === "1") {
          if (file.kind === "video" || url.searchParams.has("videoRevision")) {
            await sendProjectVideo(req, res, file, url.searchParams.get("videoRevision")); return;
          }
          send(res, 200, file.body, { "Content-Type": file.mime, "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "sandbox; default-src 'none'", "Content-Disposition": disposition("inline", file.name) }); return;
        }
        sendJson(res, 200, file); return;
      }

      // 本机同源打开操作。消息引用的项目外文件不经过工作区读写或项目打开接口。
      const projectOpen = pathname === "/api/open-targets" ? [pathname] : pathname.match(/^\/api\/sessions\/([^/]+)\/(open|open-external-file)$/);
      if (projectOpen) {
        const peer = String(req.socket.remoteAddress || "").replace(/^::ffff:/, ""), host = hostParts(req.headers.host);
        const fetchSite = req.headers["sec-fetch-site"];
        if (!isLocalHostname(peer) || Number(host.port) !== server.address()?.port || req.headers.origin && req.headers.origin !== `http://${req.headers.host}`
            || fetchSite && !["same-origin", "none"].includes(fetchSite)
            || method !== "GET" && req.headers.origin !== `http://${req.headers.host}`) {
          sendJson(res, 403, { error: "same_origin_required" }); return;
        }
        if (url.search) { sendJson(res, 400, { error: "invalid_query" }); return; }
        if (pathname === "/api/open-targets") {
          if (method !== "GET") { send(res, 405, "method not allowed", { Allow: "GET" }); return; }
          sendJson(res, 200, relay.listOpenTargets()); return;
        }
        if (method !== "POST") { send(res, 405, "method not allowed", { Allow: "POST" }); return; }
        let id;
        try { id = decodeURIComponent(projectOpen[1]); }
        catch (_) { sendJson(res, 400, { error: "invalid_session_id" }); return; }
        if (!/^[a-zA-Z0-9_-]{1,160}$/.test(id)) { sendJson(res, 400, { error: "invalid_session_id" }); return; }
        if (projectOpen[2] === "open-external-file") {
          if (String(req.headers["content-type"] || "").split(";")[0].trim() !== "application/json") {
            sendJson(res, 415, { error: "Content-Type 必须是 application/json" }); return;
          }
          sendJson(res, 200, await relay.openSessionExternalFile(id, await readJson(req, 32 * 1024))); return;
        }
        sendJson(res, 200, await relay.openSessionProjectPath(id, await readJson(req))); return;
      }

      const libraryEntry = pathname.match(/^\/api\/library\/(skills|mcp)\/([^/]+)$/);
      const libraryMcpConfigure = pathname.match(/^\/api\/library\/mcp\/([^/]+)\/configure$/);
      const plugin = pathname.match(/^\/api\/plugins\/([a-f0-9]{24})$/);
      const probe = pathname.match(/^\/api\/mcp\/([a-f0-9]{24})\/probe$/);
      const customPluginOne = pathname.match(/^\/api\/custom-plugins\/(plg_[a-f0-9]{24})$/);
      const customPluginExport = pathname.match(/^\/api\/custom-plugins\/(plg_[a-f0-9]{24})\/export$/);
      const customAppOne = pathname.match(/^\/api\/custom-apps\/(app_[a-f0-9]{24})$/);
      const customAppLaunch = pathname.match(/^\/api\/custom-apps\/(app_[a-f0-9]{24})\/launch$/);
      const customAppExport = pathname.match(/^\/api\/custom-apps\/(app_[a-f0-9]{24})\/export$/);
      if (pathname === "/api/library" || pathname === "/api/library/sync" || pathname === "/api/library/check-changes" || pathname === "/api/library/skills" ||
          pathname === "/api/library/prune-missing" || pathname === "/api/library/resolve-conflict" ||
          libraryEntry || libraryMcpConfigure || pathname === "/api/plugins/install" || plugin || probe || pathname === "/api/system/browse-file" ||
          pathname === "/api/custom-plugins" || pathname === "/api/custom-plugins/import" || customPluginOne || customPluginExport ||
          pathname === "/api/custom-apps" || pathname === "/api/custom-apps/detect" || customAppOne || customAppLaunch || customAppExport) {
        const peer = String(req.socket.remoteAddress || "").replace(/^::ffff:/, ""), host = hostParts(req.headers.host);
        if (!isLocalHostname(peer) || Number(host.port) !== server.address()?.port
            || req.headers.origin && req.headers.origin !== `http://${req.headers.host}`
            || req.headers["sec-fetch-site"] && !["same-origin", "none"].includes(req.headers["sec-fetch-site"])
            || method !== "GET" && req.headers.origin !== `http://${req.headers.host}`) {
          sendJson(res, 403, { error: "same_origin_required" }); return;
        }
        if (url.search) { sendJson(res, 400, { error: "invalid_query" }); return; }
        if (pathname === "/api/system/browse-file" && method === "POST") {
          const body = await readJson(req, 4096);
          if (!body || typeof body !== "object" || Array.isArray(body)) { sendJson(res, 400, { error: "请选择有效的文件类型" }); return; }
          if (typeof relay.browseFile !== "function") { sendJson(res, 501, { path: null, error: "当前服务不支持文件选择" }); return; }
          if (!res.destroyed) sendJson(res, 200, await relay.browseFile(body));
          return;
        }
        if (pathname === "/api/plugins/install" && method === "POST") { sendJson(res, 201, relay.installPlugin(await readJson(req, 65536))); return; }
        if (plugin && method === "PATCH") { sendJson(res, 200, relay.updatePlugin(plugin[1], await readJson(req, 65536))); return; }
        if (plugin && method === "DELETE") { sendJson(res, 200, relay.uninstallPlugin(plugin[1], await readJson(req, 1024))); return; }
        if (probe && method === "POST") {
          const body = await readJson(req, 1024);
          if (res.destroyed) return;
          const controller = new AbortController();
          const cancel = () => controller.abort();
          res.once("close", cancel);
          try { sendJson(res, 200, await relay.probeMcp(probe[1], body, controller.signal)); }
          finally { res.off("close", cancel); }
          return;
        }
        if (pathname === "/api/custom-plugins" && method === "GET") { sendJson(res, 200, relay.listCustomPlugins()); return; }
        if (pathname === "/api/custom-plugins" && method === "POST") { sendJson(res, 201, relay.createCustomPlugin(await readJson(req, 262144))); return; }
        if (pathname === "/api/custom-plugins/import" && method === "POST") { sendJson(res, 201, relay.importCustomPlugin(await readJson(req, 524288))); return; }
        if (customPluginExport && method === "GET") { sendJson(res, 200, relay.exportCustomPlugin(customPluginExport[1])); return; }
        if (customPluginOne && method === "PATCH") { sendJson(res, 200, relay.updateCustomPlugin(customPluginOne[1], await readJson(req, 262144))); return; }
        if (customPluginOne && method === "DELETE") { sendJson(res, 200, relay.deleteCustomPlugin(customPluginOne[1])); return; }
        if (pathname === "/api/custom-apps" && method === "GET") { sendJson(res, 200, relay.listCustomApps()); return; }
        if (pathname === "/api/custom-apps" && method === "POST") { sendJson(res, 201, relay.createCustomApp(await readJson(req, 65536))); return; }
        if (pathname === "/api/custom-apps/detect" && method === "POST") {
          await readJson(req, 1024);
          sendJson(res, 200, relay.detectCommonApps()); return;
        }
        if (customAppExport && method === "GET") { sendJson(res, 200, relay.exportCustomApp(customAppExport[1])); return; }
        if (customAppLaunch && method === "POST") {
          const body = await readJson(req, 16384);
          if (!body || typeof body !== "object" || Array.isArray(body)) { sendJson(res, 400, { error: "启动参数必须是对象" }); return; }
          if (!res.destroyed) sendJson(res, 200, await relay.launchCustomApp(customAppLaunch[1], body));
          return;
        }
        if (customAppOne && method === "PATCH") { sendJson(res, 200, relay.updateCustomApp(customAppOne[1], await readJson(req, 65536))); return; }
        if (customAppOne && method === "DELETE") { sendJson(res, 200, relay.deleteCustomApp(customAppOne[1])); return; }
        if (pathname === "/api/library/prune-missing" && method === "POST") {
          const body = String(req.headers["content-type"] || "").includes("application/json") ? await readJson(req, 65536) : {};
          sendJson(res, 200, relay.pruneMissingLibrary(body)); return;
        }
        if (pathname === "/api/library/resolve-conflict" && method === "POST") {
          sendJson(res, 200, relay.resolveLibraryConflict(await readJson(req, 16384))); return;
        }
        if (libraryMcpConfigure && method === "POST") {
          sendJson(res, 200, relay.configureMcpEntry(decodeURIComponent(libraryMcpConfigure[1]), await readJson(req, 65536))); return;
        }
        if (pathname === "/api/library/skills" && method === "PATCH") { sendJson(res, 200, relay.patchSkillBatch(await readJson(req))); return; }
        if (pathname === "/api/library" && method === "GET") { sendJson(res, 200, await relay.listLibrary()); return; }
        if (pathname === "/api/library/sync" && method === "POST") { sendJson(res, 200, await relay.syncLibrary(await readJson(req))); return; }
        if (pathname === "/api/library/check-changes" && method === "POST") {
          const ct = String(req.headers["content-type"] || "");
          const body = ct.includes("application/json") ? await readJson(req, 4096) : {};
          if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some(k => k !== "force")
              || (body.force !== undefined && typeof body.force !== "boolean")) {
            sendJson(res, 400, { error: "参数无效，仅支持可选布尔字段 force" }); return;
          }
          sendJson(res, 200, await callCheckLibraryChanges(body)); return;
        }
        if (libraryEntry && method === "PATCH") { sendJson(res, 200, await relay.patchLibraryEntry(libraryEntry[1], decodeURIComponent(libraryEntry[2]), await readJson(req))); return; }
        sendJson(res, 405, { error: "method_not_allowed" }); return;
      }

      if (pathname === "/api/market/catalog" || pathname === "/api/market/install" || pathname === "/api/market/uninstall") {
        const peer = String(req.socket.remoteAddress || "").replace(/^::ffff:/, ""), host = hostParts(req.headers.host);
        if (!isLocalHostname(peer) || Number(host.port) !== server.address()?.port
            || req.headers.origin && req.headers.origin !== `http://${req.headers.host}`
            || req.headers["sec-fetch-site"] && !["same-origin", "none"].includes(req.headers["sec-fetch-site"])
            || method !== "GET" && req.headers.origin !== `http://${req.headers.host}`) {
          sendJson(res, 403, { error: "same_origin_required" }); return;
        }
        if (pathname === "/api/market/catalog") {
          if (method !== "GET") { sendJson(res, 405, { error: "method_not_allowed" }); return; }
          const keys = [...url.searchParams.keys()];
          if (keys.length !== new Set(keys).size || keys.some(k => k !== "refresh")) {
            sendJson(res, 400, { error: "invalid_query" }); return;
          }
          const refreshRaw = url.searchParams.get("refresh");
          if (refreshRaw != null && !["0", "1", "true", "false"].includes(refreshRaw)) {
            sendJson(res, 400, { error: "invalid_query" }); return;
          }
          const refresh = refreshRaw === "1" || refreshRaw === "true";
          sendJson(res, 200, await callMarketCatalog({ refresh })); return;
        }
        if (url.search) { sendJson(res, 400, { error: "invalid_query" }); return; }
        if (pathname === "/api/market/install") {
          if (method !== "POST") { sendJson(res, 405, { error: "method_not_allowed" }); return; }
          const body = await readJson(req, 16384);
          if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some(k => !["id", "confirm"].includes(k))) {
            sendJson(res, 400, { error: "安装请求参数无效" }); return;
          }
          sendJson(res, 200, await callMarketInstall(body)); return;
        }
        if (pathname === "/api/market/uninstall") {
          if (method !== "POST") { sendJson(res, 405, { error: "method_not_allowed" }); return; }
          const body = await readJson(req, 16384);
          if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some(k => k !== "id")) {
            sendJson(res, 400, { error: "卸载请求参数无效" }); return;
          }
          sendJson(res, 200, await callMarketUninstall(body)); return;
        }
      }

      if (method === "DELETE" && /^\/api\/sessions\/[^/]+$/.test(pathname)) {
        const peer = String(req.socket.remoteAddress || "").replace(/^::ffff:/, ""), host = hostParts(req.headers.host);
        if (!isLocalHostname(peer) || Number(host.port) !== server.address()?.port || req.headers.origin !== `http://${req.headers.host}`) {
          sendJson(res, 403, { error: "same_origin_required" }); return;
        }
        if (url.search) { sendJson(res, 400, { error: "invalid_query" }); return; }
      }

      const projectAction = pathname.match(/^\/api\/projects\/([^/]+)\/(archive-chats|archived-chats|restore-chat|reveal|trash|restore|purge)$/);
      if (projectAction || pathname === "/api/projects/relocate" || pathname === "/api/project-trash" || pathname.startsWith("/api/project-trash/")) {
        const peer = String(req.socket.remoteAddress || "").replace(/^::ffff:/, "");
        const host = hostParts(req.headers.host);
        if (!isLocalHostname(peer) || !isAllowedRequest(req, server.address()?.port) || Number(host.port) !== server.address()?.port
            || req.headers.origin && req.headers.origin !== `http://${req.headers.host}`
            || method !== "GET" && req.headers.origin !== `http://${req.headers.host}`) { sendJson(res, 403, { error: "same_origin_required" }); return; }
        if (pathname === "/api/projects/relocate") {
          if (method !== "POST") { sendJson(res, 405, { error: "method_not_allowed" }); return; }
          if (req.headers["sec-fetch-site"] && !["same-origin", "none"].includes(req.headers["sec-fetch-site"])) { sendJson(res, 403, { error: "same_origin_required" }); return; }
          if (url.search) { sendJson(res, 400, { error: "invalid_query" }); return; }
          sendJson(res, 200, await relay.relocateProject(await readJson(req, 256 * 1024))); return;
        }
        if (projectAction) {
          const id = decodeURIComponent(projectAction[1]), action = projectAction[2];
          if (action === "archived-chats" && method === "GET") {
            if ([...url.searchParams.keys()].some(k => !["cursor", "limit"].includes(k))) { sendJson(res, 400, { error: "invalid_query" }); return; }
            sendJson(res, 200, await relay.listProjectArchivedChats(id, url.searchParams)); return;
          }
          if (method === "POST") {
            if (url.search) { sendJson(res, 400, { error: "invalid_query" }); return; }
            const methods = { "archive-chats": "archiveProjectChats", "restore-chat": "restoreProjectChat", reveal: "revealProject", trash: "trashProject", restore: "restoreTrashedProject", purge: "purgeTrashedProject" };
            if (methods[action]) { sendJson(res, 200, await relay[methods[action]](id, await readJson(req))); return; }
          }
        } else {
          if (method === "GET" && pathname === "/api/project-trash") { sendJson(res, 200, relay.listProjectTrash()); return; }
          if (method === "PATCH" && pathname === "/api/project-trash/settings") { sendJson(res, 200, relay.patchProjectTrashSettings(await readJson(req))); return; }
          if (method === "POST" && pathname === "/api/project-trash/purge") { sendJson(res, 200, await relay.purgeProjectTrash(await readJson(req))); return; }
        }
        sendJson(res, 405, { error: "method_not_allowed" }); return;
      }

      // Local transcripts contain user content. Never expose a path-based file
      // reader or let a different local web origin import them into MH.
      if (pathname === "/api/native-sessions" || pathname.startsWith("/api/native-sessions/")) {
        const peer = String(req.socket.remoteAddress || "").replace(/^::ffff:/, "");
        if (!isAllowedRequest(req, server.address()?.port) || !isLocalHostname(peer)
            || req.headers.origin && req.headers.origin !== `http://${req.headers.host}`
            || req.headers["sec-fetch-site"] && !["same-origin", "none"].includes(req.headers["sec-fetch-site"])
            || method !== "GET" && req.headers.origin !== `http://${req.headers.host}`) {
          sendJson(res, 403, { error: "same_origin_required" }); return;
        }
        if (method === "GET" && pathname === "/api/native-sessions") {
          if ([...url.searchParams.keys()].some(key => !["engine", "projectKey", "cursor", "limit", "refresh"].includes(key))) {
            sendJson(res, 400, { error: "invalid_native_session_query" }); return;
          }
          sendJson(res, 200, await relay.listNativeSessions(Object.fromEntries(url.searchParams))); return;
        }
        const forSession = pathname.match(/^\/api\/native-sessions\/for-session\/([a-zA-Z0-9_-]{1,160})$/);
        if (forSession && method === "GET") {
          if (url.search) { sendJson(res, 400, { error: "invalid_native_session_query" }); return; }
          sendJson(res, 200, await relay.nativeSourcesForSession(forSession[1])); return;
        }
        const nativeFile = pathname.match(/^\/api\/native-sessions\/(nh_[a-f0-9]{64})\/file$/);
        if (nativeFile && method === "GET") {
          const keys = [...url.searchParams.keys()];
          if (keys.length !== new Set(keys).size) { sendJson(res, 400, { error: "重复的原生文件参数" }); return; }
          if (!validFileQuery(url.searchParams)) { sendJson(res, 400, { error: "invalid_project_file_query" }); return; }
          const { videoRevision, ...nativeParams } = Object.fromEntries(url.searchParams);
          const result = await readPreviewFile(url.searchParams, () => relay.readNativeProjectFile(nativeFile[1], nativeParams));
          if (url.searchParams.get("raw") === "1") {
            if (result.kind === "video" || videoRevision) {
              await sendProjectVideo(req, res, result, videoRevision); return;
            }
            res.writeHead(200, { ...BASE_SECURITY_HEADERS, "Content-Type": result.mime, "Content-Length": result.body.length,
              "Cache-Control": "no-store", "Cross-Origin-Resource-Policy": "same-origin",
              "Content-Security-Policy": "sandbox; default-src 'none'" });
            res.end(result.body);
          } else sendJson(res, 200, result);
          return;
        }
        const entry = pathname.match(/^\/api\/native-sessions\/(nh_[a-f0-9]{64})(\/(?:import|reference|messages))?$/);
        if (entry && method === "GET" && entry[2] === "/messages") {
          const keys = [...url.searchParams.keys()];
          if (keys.some(key => !["cursor", "limit"].includes(key)) || keys.length !== new Set(keys).size) {
            sendJson(res, 400, { error: "invalid_native_message_query" }); return;
          }
          sendJson(res, 200, await relay.readNativeSessionPage(entry[1], Object.fromEntries(url.searchParams))); return;
        }
        if (entry && method === "GET" && !entry[2]) {
          sendJson(res, 200, await relay.readNativeSession(entry[1])); return;
        }
        if (entry && method === "POST" && ["/import", "/reference"].includes(entry[2])) {
          if (url.search) { sendJson(res, 400, { error: "invalid_native_session_query" }); return; }
          const body = await readJson(req, 1024);
          if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length) {
            sendJson(res, 400, { error: "native_session_" + entry[2].slice(1) + "_takes_no_options" }); return;
          }
          const result = await (entry[2] === "/reference" ? relay.referenceNativeSession(entry[1]) : relay.importNativeSession(entry[1]));
          sendJson(res, result.created ? 201 : 200, result); return;
        }
        sendJson(res, 404, { error: "native_session_not_found" }); return;
      }

      const nativeAgentActivityRoute = pathname.match(/^\/api\/sessions\/([^/]+)\/native-agents\/([^/]+)\/activity$/);
      if (nativeAgentActivityRoute) {
        const peer = String(req.socket.remoteAddress || "").replace(/^::ffff:/, "");
        if (!isAllowedRequest(req, server.address()?.port) || !isLocalHostname(peer)
            || req.headers.origin && req.headers.origin !== `http://${req.headers.host}`
            || req.headers["sec-fetch-site"] && !["same-origin", "none"].includes(req.headers["sec-fetch-site"])) {
          sendJson(res, 403, { error: "same_origin_required" }); return;
        }
        if (method !== "GET") { sendJson(res, 405, { error: "method_not_allowed" }); return; }
        let sid, cid;
        try {
          sid = decodeURIComponent(nativeAgentActivityRoute[1]);
          cid = decodeURIComponent(nativeAgentActivityRoute[2]);
        } catch (_) {
          sendJson(res, 400, { error: "invalid_native_agent_id" }); return;
        }
        const reader = relay.nativeAgentActivity || (relay._nativeAgentActivity || (relay._nativeAgentActivity = createNativeAgentActivity(relay.options?.nativeAgentActivity)));
        const data = await reader.readForSession(relay, sid, cid);
        sendJson(res, 200, data); return;
      }

      const sessionSwarmRoute = pathname.match(/^\/api\/sessions\/([^/]+)\/swarm$/);
      if (sessionSwarmRoute) {
        const peer = String(req.socket.remoteAddress || "").replace(/^::ffff:/, "");
        if (!isAllowedRequest(req, server.address()?.port) || !isLocalHostname(peer)
            || req.headers.origin && req.headers.origin !== `http://${req.headers.host}`
            || req.headers["sec-fetch-site"] && !["same-origin", "none"].includes(req.headers["sec-fetch-site"])) {
          sendJson(res, 403, { error: "same_origin_required" }); return;
        }
        if (method !== "GET") { sendJson(res, 405, { error: "method_not_allowed" }); return; }
        let sid;
        try {
          sid = decodeURIComponent(sessionSwarmRoute[1]);
        } catch (_) {
          sendJson(res, 400, { error: "invalid_session_id" }); return;
        }
        const reader = relay.nativeAgentActivity || (relay._nativeAgentActivity || (relay._nativeAgentActivity = createNativeAgentActivity(relay.options?.nativeAgentActivity)));
        const data = await reader.readSwarmForSession(relay, sid);
        sendJson(res, 200, data); return;
      }

      const sourceRoute = pathname === "/api/model-sources" || pathname.startsWith("/api/model-sources/");
      const agyAccountRoute = pathname === "/api/antigravity/accounts" || pathname.startsWith("/api/antigravity/accounts/");
      const runtimeRelease = pathname.match(/^\/api\/sessions\/([^/]+)\/runtime\/release$/);
      const runtimePrewarm = pathname === "/api/runtimes/prewarm";
      const runtimeCleanup = pathname === "/api/runtimes/cleanup-temporary";
      if (sourceRoute || agyAccountRoute || pathname === "/api/runtimes" || runtimePrewarm || runtimeCleanup || runtimeRelease) {
        const actualPort = server.address()?.port;
        const peer = String(req.socket.remoteAddress || "").replace(/^::ffff:/, "");
        if (!isAllowedRequest(req, actualPort) || !isLocalHostname(peer) ||
            (method !== "GET" && req.headers.origin !== `http://${req.headers.host}`)) {
          sendJson(res, 403, { error: "same_origin_required" }); return;
        }
        try {
          if (agyAccountRoute) {
            try {
              const mgr = relay.antigravityAccounts;
              if (!mgr) { sendJson(res, 503, { error: "Antigravity 账号管理服务不可用", code: "ANTIGRAVITY_ACCOUNTS_UNAVAILABLE" }); return; }
              const oauthExperimentalEnabled = Boolean(relay.getSettings?.()?.antigravityOAuthExperimentalEnabled === true);
              if (method === "GET" && pathname === "/api/antigravity/accounts") {
                const detectCli = url.searchParams.get("detect") === "1" || url.searchParams.get("detect") === "true";
                sendJson(res, 200, await mgr.listAccounts({ detectCli, oauthExperimentalEnabled })); return;
              }
              const avatar = pathname.match(/^\/api\/antigravity\/accounts\/([A-Za-z0-9_-]{3,80})\/avatar$/);
              if (avatar) {
                res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
                res.setHeader("X-Content-Type-Options", "nosniff");
                if (method !== "GET") { send(res, 405, "method not allowed", { Allow: "GET" }); return; }
                // A same-origin <img> with no-referrer sends neither Origin nor Referer.
                if (!isSameOriginWrite(req) || Number(hostParts(req.headers.host).port || 80) !== actualPort) {
                  sendJson(res, 403, { error: "same_origin_required" }); return;
                }
                if (url.search) { sendJson(res, 400, { error: "invalid_avatar_query" }); return; }
                const { mime, bytes } = await mgr.getAvatar(avatar[1]);
                if (!res.destroyed) send(res, 200, bytes, {
                  "Content-Type": mime, "Cache-Control": "private, no-store",
                  "Content-Security-Policy": "sandbox; default-src 'none'",
                });
                return;
              }
              if (method === "POST" && pathname === "/api/antigravity/accounts/oauth/start") {
                const body = await readJson(req, 8192);
                sendJson(res, 200, await mgr.startOAuthFlow(body || {}, { oauthExperimentalEnabled })); return;
              }
              const oauthStatusMatch = pathname.match(/^\/api\/antigravity\/accounts\/oauth\/([^/]+)$/);
              if (method === "GET" && oauthStatusMatch) {
                sendJson(res, 200, mgr.getOAuthFlow(decodeURIComponent(oauthStatusMatch[1]))); return;
              }
              const oauthCompleteMatch = pathname.match(/^\/api\/antigravity\/accounts\/oauth\/([^/]+)\/complete$/);
              if (method === "POST" && oauthCompleteMatch) {
                const body = await readJson(req, 16384);
                sendJson(res, 200, await mgr.completeOAuthFlow({
                  flowId: decodeURIComponent(oauthCompleteMatch[1]),
                  codeOrUrl: body && (body.codeOrUrl || body.url || body.code || ""),
                }, { oauthExperimentalEnabled })); return;
              }
              const oauthCancelMatch = pathname.match(/^\/api\/antigravity\/accounts\/oauth\/([^/]+)\/cancel$/);
              if (method === "POST" && oauthCancelMatch) {
                sendJson(res, 200, mgr.cancelOAuthFlow(decodeURIComponent(oauthCancelMatch[1]))); return;
              }
              if (method === "POST" && (pathname === "/api/antigravity/accounts/cli-login" ||
                  pathname === "/api/antigravity/accounts/capture-current")) {
                const body = await readJson(req, 8192);
                const controller = new AbortController();
                const cancel = () => { if (!res.writableEnded) controller.abort(); };
                if (res.destroyed) return;
                res.once("close", cancel);
                try {
                  const result = pathname.endsWith("/cli-login")
                    ? await relay.loginAntigravityAccount(body, controller.signal)
                    : await relay.captureAntigravityAccount(body, controller.signal);
                  if (!res.destroyed) sendJson(res, 200, result);
                } finally {
                  res.off("close", cancel);
                }
                return;
              }
              if (method === "POST" && pathname === "/api/antigravity/accounts/import") {
                const body = await readJson(req, 512 * 1024);
                sendJson(res, 200, await mgr.importAccounts(body || {}, { oauthExperimentalEnabled })); return;
              }
              if (method === "POST" && pathname === "/api/antigravity/accounts/export") {
                const body = await readJson(req, 16384);
                sendJson(res, 200, await mgr.exportAccounts(body || {}, { oauthExperimentalEnabled })); return;
              }
              if (method === "POST" && pathname === "/api/antigravity/accounts/refresh-all") {
                const result = await mgr.refreshAllQuotas({ refreshProfile: true, oauthExperimentalEnabled });
                relay.invalidateAntigravityQuota?.();
                sendJson(res, 200, result); return;
              }
              const accRefreshMatch = pathname.match(/^\/api\/antigravity\/accounts\/([^/]+)\/refresh$/);
              if (method === "POST" && accRefreshMatch) {
                const acc = await mgr.refreshAccountQuota(decodeURIComponent(accRefreshMatch[1]), { refreshProfile: true, oauthExperimentalEnabled });
                if (acc.isActive) relay.invalidateAntigravityQuota?.();
                const list = await mgr.listAccounts({ oauthExperimentalEnabled });
                sendJson(res, 200, { ok: true, account: acc, ...list }); return;
              }
              const accSwitchMatch = pathname.match(/^\/api\/antigravity\/accounts\/([^/]+)\/switch$/);
              if (method === "POST" && accSwitchMatch) {
                const id = decodeURIComponent(accSwitchMatch[1]);
                const result = typeof relay.switchAntigravityAccount === "function"
                  ? await relay.switchAntigravityAccount(id)
                  : await mgr.switchAccount(id);
                sendJson(res, 200, result); return;
              }
              const oneAccMatch = pathname.match(/^\/api\/antigravity\/accounts\/([^/]+)$/);
              if (method === "PATCH" && oneAccMatch) {
                const body = await readJson(req, 8192);
                const result = await mgr.updateAccount(decodeURIComponent(oneAccMatch[1]), body || {});
                if (result.account?.isActive) relay.invalidateAntigravityQuota?.();
                sendJson(res, 200, result); return;
              }
              if (method === "DELETE" && oneAccMatch) {
                sendJson(res, 200, await mgr.removeAccount(decodeURIComponent(oneAccMatch[1]))); return;
              }
              sendJson(res, 404, { error: "not_found" }); return;
            } catch (accErr) {
              if (res.destroyed) return;
              const status = accErr?.statusCode || accErr?.status || 500;
              const code = typeof accErr?.code === "string" && accErr.code ? accErr.code : "ANTIGRAVITY_ACCOUNT_ERROR";
              const msg = redactString(String(accErr?.message || code)).slice(0, 400);
              const credentialFailure = msg === "protected_store_unavailable" ? publicCredentialFailure(accErr) : null;
              sendJson(res, status >= 400 && status <= 599 ? status : 500, {
                error: msg,
                code,
                ...(credentialFailure ? { credentialFailure } : {}),
              });
              return;
            }
          }
          if (sourceRoute) {
            const sources = relay.modelSources;
            if (!sources) { sendJson(res, 503, { error: "model_sources_unavailable" }); return; }
            if (method === "GET" && pathname === "/api/model-sources") {
              sendJson(res, 200, { sources: await sources.list() }); return;
            }
            if (method === "GET" && pathname === "/api/model-sources/reasoning-profiles") {
              sendJson(res, 200, sources.reasoningProfiles()); return;
            }
            if (method === "POST" && pathname === "/api/model-sources/reasoning/auto") {
              const body = await readJson(req, 1024);
              if (!body || typeof body !== "object" || Array.isArray(body)
                  || Object.keys(body).some(key => !["id", "expectedRevision"].includes(key))
                  || typeof body.id !== "string" || !Number.isSafeInteger(body.expectedRevision) || body.expectedRevision < 1) {
                sendJson(res, 400, { error: "invalid_auto_reasoning_body" }); return;
              }
              const assertWritable = () => {
                const tasks = Object.values(relay.store.state.tasks || {});
                const inUse = [...relay.jobs.values(), ...tasks.filter(task => ["queued", "running", "stopping"].includes(task.status))]
                  .some(task => task.sourceConnectionId === body.id || task.input?.sourceConnectionId === body.id);
                if (inUse) { const error = new Error("model_source_in_use"); error.statusCode = 409; throw error; }
              };
              assertWritable();
              sendJson(res, 200, await sources.autoReasoning(body, { assertWritable })); return;
            }
            if (method === "POST" && pathname === "/api/model-sources/discover") {
              const body = await readJson(req, 32768);
              sendJson(res, 200, await sources.discover(body)); return;
            }
            const credentialStatus = pathname.match(/^\/api\/model-sources\/([^/]+)\/credential-status$/);
            if (method === "POST" && credentialStatus) {
              const body = await readJson(req, 1024);
              if (!body || typeof body !== "object" || Array.isArray(body)
                  || Object.keys(body).some(key => key !== "revision")
                  || !Number.isSafeInteger(body.revision) || body.revision < 1) {
                sendJson(res, 400, { error: "invalid_credential_status_body" }); return;
              }
              const result = await sources.checkCredential(decodeURIComponent(credentialStatus[1]), { revision: body.revision });
              sendJson(res, 200, { available: result.available === true, credentialStorage: result.credentialStorage,
                revision: result.revision, authenticationValidated: false, inferenceValidated: false }); return;
            }
            const oneSource = pathname.match(/^\/api\/model-sources\/([^/]+)$/);
            if ((method === "POST" && pathname === "/api/model-sources") || (method === "DELETE" && oneSource)) {
              const body = await readJson(req, 131072);
              if (!body || typeof body !== "object" || Array.isArray(body)) {
                sendJson(res, 400, { error: "invalid_source_body" }); return;
              }
              const sourceId = oneSource ? decodeURIComponent(oneSource[1]) : body.id;
              const tasks = Object.values(relay.store.state.tasks || {});
              const inUse = [...relay.jobs.values(), ...tasks.filter(task => ["queued", "running", "stopping"].includes(task.status))]
                .some(task => sourceId && (task.sourceConnectionId === sourceId || task.input?.sourceConnectionId === sourceId));
              if (inUse) { sendJson(res, 409, { error: "model_source_in_use" }); return; }
              if (method === "DELETE") {
                await sources.remove(sourceId);
                sendJson(res, 200, { removed: true });
              } else {
                sendJson(res, 200, { source: await sources.upsert(body) });
              }
              return;
            }
          } else if (method === "GET" && pathname === "/api/runtimes") {
            const runtimeState = typeof relay.runtimeStatus === "function" ? await relay.runtimeStatus() : { runtimes: [], policy: null };
            const metadataDiscovery = relay.registry && typeof relay.registry.temporaryAdapterStatus === "function"
              ? relay.registry.temporaryAdapterStatus() : null;
            sendJson(res, 200, { ...runtimeState, metadataDiscovery }); return;
          } else if (method === "POST" && runtimePrewarm) {
            const body = await readJson(req, 1024);
            if (!body || typeof body !== "object" || Array.isArray(body)
                || Object.keys(body).some(key => !["engine", "sessionId", "cwd", "executionMode"].includes(key))
                || (body.engine !== undefined && typeof body.engine !== "string")
                || (body.sessionId !== undefined && typeof body.sessionId !== "string")
                || (body.cwd !== undefined && typeof body.cwd !== "string")
                || (body.executionMode !== undefined && typeof body.executionMode !== "string")) {
              sendJson(res, 400, { error: "invalid_prewarm_body" }); return;
            }
            if (typeof relay.prewarmRuntime !== "function") {
              sendJson(res, 200, { status: "unsupported" }); return;
            }
            sendJson(res, 200, await relay.prewarmRuntime(body)); return;
          } else if (method === "POST" && runtimeCleanup) {
            const body = await readJson(req, 1024);
            if (!body || typeof body !== "object" || Array.isArray(body)
                || Object.keys(body).some(key => key !== "engine")
                || (body.engine !== undefined && typeof body.engine !== "string")) {
              sendJson(res, 400, { error: "invalid_cleanup_body" }); return;
            }
            const engine = typeof body.engine === "string" && body.engine.trim() ? body.engine.trim() : undefined;
            if (!relay.registry || typeof relay.registry.retryTemporaryAdapterCleanup !== "function") {
              const metadataDiscovery = relay.registry && typeof relay.registry.temporaryAdapterStatus === "function"
                ? relay.registry.temporaryAdapterStatus() : null;
              sendJson(res, 200, { cleaned: true, ...(engine ? { engineId: engine } : {}), metadataDiscovery }); return;
            }
            try {
              const metadataDiscovery = await relay.registry.retryTemporaryAdapterCleanup(engine);
              sendJson(res, 200, { cleaned: true, ...(engine ? { engineId: engine } : {}), metadataDiscovery });
            } catch (err) {
              const metadataDiscovery = typeof relay.registry.temporaryAdapterStatus === "function"
                ? relay.registry.temporaryAdapterStatus() : null;
              const targetEngine = engine || err?.engineId || null;
              sendJson(res, err?.statusCode || 409, {
                error: typeof err?.message === "string" && err.message ? err.message : "临时运行环境尚未释放，请先重试清理",
                code: err?.code || "MODEL_DISCOVERY_CLEANUP_FAILED",
                cleaned: false,
                accepted: false,
                taskCreated: false,
                receiptUnknown: false,
                ...(targetEngine ? { engineId: targetEngine } : {}),
                cleanupEndpoint: "/api/runtimes/cleanup-temporary",
                metadataDiscovery,
              });
            }
            return;
          } else if (method === "POST" && runtimeRelease) {
            await readJson(req, 1024);
            if (typeof relay.releaseIdleRuntime !== "function") {
              sendJson(res, 503, { error: "runtime_release_unavailable" }); return;
            }
            sendJson(res, 200, await relay.releaseIdleRuntime(decodeURIComponent(runtimeRelease[1]))); return;
          }
          sendJson(res, 404, { error: "not_found" });
        } catch (error) {
          // Source credentials must never be echoed through a third-party exception.
          const status = error.statusCode || error.status || 500;
          const code = /^[a-z][a-z0-9_]{0,79}$/.test(error.code || "") ? error.code
            : /^[a-z][a-z0-9_]{0,79}$/.test(error.message || "") ? error.message : "engine_configuration_failed";
          const credentialFailure = code === "protected_store_unavailable" ? publicCredentialFailure(error) : null;
          sendJson(res, status >= 400 && status <= 599 ? status : 500,
            { error: code, ...(credentialFailure ? { credentialFailure } : {}) });
        }
        return;
      }

      if (pathname.startsWith("/api/remote/")) {
        const actualPort = server.address()?.port;
        const peer = String(req.socket.remoteAddress || "").replace(/^::ffff:/, "");
        if (!isAllowedRequest(req, actualPort) || !isLocalHostname(peer) ||
            (method !== "GET" && req.headers.origin !== `http://${req.headers.host}`)) {
          sendJson(res, 403, { error: "remote_same_origin_required" }); return;
        }
        if (method === "GET" && pathname === "/api/remote/workbench") {
          const { readRemoteWorkbench } = require("./remote-workbench");
          const modulePath = publicDir && path.resolve(publicDir, "../remote/lib/workbench.cjs");
          const project = modulePath && fs.existsSync(modulePath) ? require(modulePath).projectWorkbench : undefined;
          sendJson(res, 200, await readRemoteWorkbench(relay, project));
          return;
        }
        const lan = pathname.startsWith("/api/remote/lan/");
        const route = pathname.slice(lan ? "/api/remote/lan/".length : "/api/remote/".length);
        const action = ["connect", "disconnect", "pairing"].includes(route) ? route : null;
        const appId = route.match(/^apps\/([A-Za-z0-9_-]{1,160})$/);
        if (!(method === "GET" && ["status", "apps"].includes(route)) &&
            !(method === "DELETE" && appId) && !(method === "POST" && action)) {
          sendJson(res, 404, { error: "not_found" }); return;
        }
        try {
          const manager = await getRemoteControl(lan);
          const result = method === "GET" ? (route === "status" ? manager.status() : await manager.apps())
            : method === "DELETE" ? await manager.revokeApp(appId[1]) : await manager[action](await readJson(req, 16384));
          sendJson(res, 200, result);
        } catch (error) {
          const status = error.statusCode || error.status || 500;
          const code = /^[a-z][a-z0-9_]{0,79}$/.test(error.message || "") ? error.message : "remote_operation_failed";
          sendJson(res, status >= 400 && status <= 599 ? status : 500, { error: code });
        }
        return;
      }

      if (method === "GET" && pathname === "/api/health") {
        const runningTasks = typeof relay.runningTasks === "function" ? relay.runningTasks() : [];
        const cliUpdates = typeof relay.cliUpdateSummary === "function" ? relay.cliUpdateSummary() : { runningCount: 0, ids: [] };
        sendJson(res, 200, { ok: true, noModelCalls, listen: `127.0.0.1:${livePort}`, runningTasks, cliUpdates,
          persistence: relay.persistenceHealth?.() || { status: "healthy", writable: true },
          ...(appUpdater ? { bootId: appUpdater.bootId, appUpdate: appUpdater.status() } : {}) });
        return;
      }
      if (pathname === "/api/release/latest" || pathname === "/api/release/check") {
        const checker = getReleaseChecker();
        if (pathname === "/api/release/latest") {
          if (method !== "GET") { send(res, 405, "method not allowed", { Allow: "GET" }); return; }
          const keys = [...url.searchParams.keys()];
          if (keys.some((k) => k !== "check") || keys.length !== new Set(keys).size) {
            sendJson(res, 400, { error: "invalid_query" }); return;
          }
          const checkParam = url.searchParams.get("check");
          if (checkParam !== null && checkParam !== "0" && checkParam !== "1" && checkParam !== "true" && checkParam !== "false") {
            sendJson(res, 400, { error: "invalid_query" }); return;
          }
          const shouldCheck = checkParam === "1" || checkParam === "true";
          const current = checker.getState();
          const result = (shouldCheck && current.status === "idle")
            ? await checker.check({ force: false })
            : current;
          sendJson(res, 200, result);
          return;
        }
        if (method !== "POST") { send(res, 405, "method not allowed", { Allow: "POST" }); return; }
        if (url.search) { sendJson(res, 400, { error: "invalid_query" }); return; }
        const body = await readJson(req, 1024);
        if (body !== null && (typeof body !== "object" || Array.isArray(body)
            || Object.keys(body).some((k) => k !== "force")
            || (body.force !== undefined && typeof body.force !== "boolean"))) {
          sendJson(res, 400, { error: "invalid_release_check_body" }); return;
        }
        const result = await checker.check({ force: body?.force === true });
        sendJson(res, 200, result);
        return;
      }
      if (pathname === "/api/storage/info" || pathname === "/api/storage/cleanup" || pathname === "/api/storage/relocate") {
        const ctx = resolveStorageContext();
        if (!ctx.dataDir) {
          sendJson(res, 503, { ok: false, error: "存储管理服务不可用", code: "STORAGE_UNAVAILABLE" });
          return;
        }
        try {
          if (pathname === "/api/storage/info") {
            if (method !== "GET") { send(res, 405, "method not allowed", { Allow: "GET" }); return; }
            if (url.search) { sendJson(res, 400, { ok: false, error: "invalid_query" }); return; }
            const info = await inspectStorageUsage({
              dataDir: ctx.dataDir,
              dataRoot: ctx.currentDataRoot,
              configPath: ctx.configPath,
              defaultDataRoot: ctx.defaultDataRoot,
            });
            sendJson(res, 200, info);
            return;
          }
          if (method !== "POST") { send(res, 405, "method not allowed", { Allow: "POST" }); return; }
          if (url.search) { sendJson(res, 400, { ok: false, error: "invalid_query" }); return; }
          const body = await readJson(req, 4096);
          if (!body || typeof body !== "object" || Array.isArray(body)) {
            sendJson(res, 400, { ok: false, error: "请求体格式无效", code: "INVALID_BODY" });
            return;
          }
          if (pathname === "/api/storage/cleanup") {
            if (Object.keys(body).some((k) => k !== "targets" && k !== "artifactsMaxAgeDays")) {
              sendJson(res, 400, { ok: false, error: "包含不支持的清理参数", code: "INVALID_BODY" });
              return;
            }
            const result = await cleanupStorage({
              dataDir: ctx.dataDir,
              dataRoot: ctx.currentDataRoot,
              configPath: ctx.configPath,
              defaultDataRoot: ctx.defaultDataRoot,
              targets: body.targets,
              artifactsMaxAgeDays: body.artifactsMaxAgeDays,
            });
            sendJson(res, 200, result);
            return;
          }
          if (Object.keys(body).some((k) => k !== "targetDataRoot")) {
            sendJson(res, 400, { ok: false, error: "包含不支持的迁移参数", code: "INVALID_BODY" });
            return;
          }
          const isBusy = () => Boolean(
            (typeof relay.runningTasks === "function" && relay.runningTasks().length > 0)
            || (typeof relay.cliUpdateSummary === "function" && (relay.cliUpdateSummary()?.runningCount || 0) > 0)
            || Object.values(relay.store?.state?.tasks || {}).some((task) => ["queued", "starting", "running", "stopping"].includes(task?.status))
          );
          const result = await relocateDataRoot({
            currentDataDir: ctx.dataDir,
            currentDataRoot: ctx.currentDataRoot,
            targetDataRoot: body.targetDataRoot,
            configPath: ctx.configPath,
            appRoot: ctx.appRoot,
            isBusy,
            flushBeforeCopy: async () => {
              if (typeof relay.flushPendingSave === "function") await relay.flushPendingSave({ force: true });
              else if (typeof relay.saveNow === "function") relay.saveNow();
            },
          });
          sendJson(res, 200, result);
        } catch (err) {
          const status = err && Number.isInteger(err.statusCode) && err.statusCode >= 400 && err.statusCode <= 599 ? err.statusCode : 500;
          sendJson(res, status, {
            ok: false,
            error: (err && typeof err.message === "string" && err.message) || "存储操作失败",
            ...(err && err.code ? { code: err.code } : {}),
          });
        }
        return;
      }
      if (pathname === "/api/app/update-status" || pathname === "/api/app/update-events" || pathname === "/api/app/restart" || pathname === "/api/app/shutdown" || pathname === "/api/app/flush" || pathname === "/api/app/relaunch-desktop") {
        const peer = String(req.socket.remoteAddress || "").replace(/^::ffff:/, "");
        const actualPort = server.address()?.port;
        if (!isAllowedRequest(req, actualPort) || !isLocalHostname(peer)
            || req.headers.origin && req.headers.origin !== `http://${req.headers.host}`
            || req.headers["sec-fetch-site"] && !["same-origin", "none"].includes(req.headers["sec-fetch-site"])
            || method !== "GET" && req.headers.origin !== `http://${req.headers.host}`) {
          sendJson(res, 403, { error: "same_origin_required" }); return;
        }
        if (url.search) { sendJson(res, 400, { error: "invalid_query" }); return; }
        if (pathname === "/api/app/update-status") {
          if (method !== "GET") { send(res, 405, "method not allowed", { Allow: "GET" }); return; }
          const runningTasks = typeof relay.runningTasks === "function" ? relay.runningTasks() : [];
          const cliUpdates = typeof relay.cliUpdateSummary === "function" ? relay.cliUpdateSummary() : { runningCount: 0 };
          const base = appUpdater ? appUpdater.checkNow() : { supported: false, canRestart: false, canShutdown: false, available: false, restarting: false };
          sendJson(res, 200, { ...base, busyCount: runningTasks.length + (cliUpdates.runningCount || 0) }); return;
        }
        if (pathname === "/api/app/update-events") {
          if (method !== "GET") { send(res, 405, "method not allowed", { Allow: "GET" }); return; }
          if (!appUpdater) { sendJson(res, 404, { error: "app_update_unavailable" }); return; }
          // checkNow may synchronously notify existing listeners. Evaluate it
          // before registering this one, so headers always precede update frames.
          streams.open(req, res, "update", appUpdater.checkNow(), sink => {
            const writer = createEventWriter(sink);
            const unsubscribe = appUpdater.subscribe(snapshot => writer.send("update", () => eventFrame("update", snapshot)));
            return () => { writer.close(); unsubscribe(); };
          });
          return;
        }
        if (method !== "POST") { send(res, 405, "method not allowed", { Allow: "POST" }); return; }
        if (pathname === "/api/app/flush") {
          const flushBody = await readJson(req, 1024);
          if (!flushBody || typeof flushBody !== "object" || Array.isArray(flushBody)
              || Object.keys(flushBody).some((key) => key !== "force")
              || (flushBody.force !== undefined && typeof flushBody.force !== "boolean")) {
            sendJson(res, 400, { error: "invalid_flush_body" }); return;
          }
          try {
            const flushed = typeof relay.flushPendingSave === "function"
              ? await relay.flushPendingSave({ force: flushBody.force === true })
              : (typeof relay.saveNow === "function" ? (relay.saveNow(), { persisted: true, flushed: true }) : { persisted: false, flushed: false });
            sendJson(res, 200, { ok: true, ...flushed });
          } catch (err) {
            const status = err && Number.isInteger(err.statusCode) && err.statusCode >= 400 && err.statusCode <= 599 ? err.statusCode : 503;
            sendJson(res, status, {
              ok: false,
              error: (err && typeof err.message === "string" && err.message) || "刷新本地持久化失败",
              ...(err && err.code ? { code: err.code } : {}),
            });
          }
          return;
        }
        const body = await readJson(req, 1024);
        if (!body || typeof body !== "object" || Array.isArray(body)
            || Object.keys(body).some((key) => key !== "force" && !(pathname === "/api/app/restart" && key === "resumeAfterRestart"))
            || (body.resumeAfterRestart !== undefined && typeof body.resumeAfterRestart !== "boolean")
            || (body.force !== undefined && typeof body.force !== "boolean")) {
          sendJson(res, 400, { error: "invalid_restart_body" }); return;
        }
        if (pathname === "/api/app/relaunch-desktop") {
          if (Object.keys(body).length > 0) { sendJson(res, 400, { error: "invalid_restart_body" }); return; }
          if (!appUpdater || !appUpdater.canRelaunchDesktop) {
            sendJson(res, 501, { error: "relaunch_desktop_unsupported", message: "当前运行方式不支持自动切换桌面窗口" }); return;
          }
          const syntax = appUpdater.validateBeforeRestart();
          if (!syntax.ok) {
            sendJson(res, 400, { error: "syntax_check_failed", file: syntax.file, message: `检测到 ${syntax.file} 存在语法问题，暂未切换窗口：${syntax.message}` }); return;
          }
          try {
            const launched = appUpdater.triggerRelaunchDesktop();
            sendJson(res, 202, { ok: true, scheduled: launched && launched.scheduled !== false });
          } catch (err) {
            sendJson(res, err && err.statusCode || 500, { error: err && err.code || "relaunch_desktop_failed", message: err && err.message || "无法启动新版桌面窗口" });
          }
          return;
        }
        if (relay.closing || relay.appExitScheduled || relay.store?.state?.restartRecovery) {
          sendJson(res, 409, { error: "restart_pending", message: "正在处理上一次重启或关闭请求，请稍后再试" }); return;
        }
        const cliUpdates = relay.cliUpdateSummary?.() || { runningCount: 0 };
        if (cliUpdates.runningCount) {
          sendJson(res, 409, { code: "CLI_UPDATE_BUSY", error: "cli_update_busy",
            message: "终端更新或清理尚未完成，请稍后再试" }); return;
        }
        const runningTasks = typeof relay.runningTasks === "function" ? [...relay.runningTasks()] : [];
        const allTasks = Object.values(relay.store?.state?.tasks || {});
        // Admission and image preparation can precede relay.jobs registration.
        const activeIds = new Set(runningTasks.map(item => item.taskId));
        for (const task of allTasks) {
          if (["starting", "running", "stopping"].includes(task?.status) && !activeIds.has(task.id)) {
            runningTasks.push({ taskId: task.id, sessionId: task.sessionId, engine: task.input?.engine || task.engine });
          }
        }
        if (pathname === "/api/app/shutdown") {
          if (!appUpdater || !appUpdater.canShutdown) {
            sendJson(res, 501, { error: "shutdown_unsupported", message: "当前运行方式不支持应用内关闭服务" }); return;
          }
          if (body.force === true && appUpdater.canForceShutdown === false) {
            sendJson(res, 409, { error: "force_shutdown_unsupported", message: "当前运行方式仅支持在空闲时关闭后台服务" }); return;
          }
          const busyCount = runningTasks.length + allTasks.filter(task => task?.status === "queued").length;
          if (busyCount > 0 && body.force !== true) {
            // Even when running tasks keep the detached backend alive, flush any
            // pending deferred chat writes/drafts immediately so a subsequent OS
            // shutdown or power-off cannot drop recent streaming progress.
            try { await relay.flushPendingSave?.({ force: false }); } catch (_) {}
            sendJson(res, 409, {
              error: "tasks_running",
              busyCount,
              message: `当前有 ${busyCount} 个任务正在运行或排队，未停止后台服务`,
            });
            return;
          }
          relay.declineTaskRestart?.("RESTART_SHUTDOWN");
          relay.appExitScheduled = true;
          let triggered = false;
          const fire = async () => {
            if (triggered) return;
            triggered = true;
            try { await appUpdater.triggerShutdown({ force: body.force === true }); }
            catch {
              relay.appExitScheduled = false;
              relay.cancelTaskRestart?.();
              relay.emitGlobal?.("scheduler-error", { code: "APP_SHUTDOWN_FAILED" });
            }
          };
          res.once("finish", () => setImmediate(fire));
          const fallback = setTimeout(fire, 150);
          if (typeof fallback.unref === "function") fallback.unref();
          sendJson(res, 202, { ok: true, shuttingDown: true });
          return;
        }
        if (!appUpdater || !appUpdater.canRestart) {
          sendJson(res, 501, { error: "restart_unsupported", message: "当前运行方式不支持应用内重启" }); return;
        }
        const queuedTasks = allTasks
          .filter((task) => task && task.status === "queued" && typeof task.id === "string")
          .sort((a, b) => String(a.createdAt || "").localeCompare(String(b.createdAt || "")));
        const resumableTaskIds = [...new Set([
          ...runningTasks.map((item) => item && item.taskId).filter((id) => typeof id === "string" && id),
          ...queuedTasks.map((item) => item.id),
        ])];
        const busyCount = runningTasks.length;
        if (busyCount > 0 && body.force !== true) {
          const tasks = runningTasks.map((item) => {
            const session = item && item.sessionId ? relay.store?.state?.sessions?.[item.sessionId] : null;
            return {
              taskId: item && item.taskId || null,
              sessionId: item && item.sessionId || null,
              engine: item && item.engine || null,
              title: (session && session.title) || "进行中的任务",
            };
          });
          sendJson(res, 409, {
            error: "tasks_running",
            busyCount,
            tasks,
            queuedCount: queuedTasks.length,
            cliUpdateCount: cliUpdates.runningCount || 0,
            message: `当前有 ${busyCount} 个任务正在运行，更新重启需要先结束它们`,
          });
          return;
        }
        const syntax = appUpdater.validateBeforeRestart();
        if (!syntax.ok) {
          sendJson(res, 400, { error: "syntax_check_failed", file: syntax.file, message: `检测到 ${syntax.file} 存在语法问题，暂未重启：${syntax.message}` }); return;
        }
        const recoveryManaged = typeof body.resumeAfterRestart === "boolean" && typeof relay.stageTaskRestart === "function";
        const acceptedIds = recoveryManaged ? (body.resumeAfterRestart ? relay.stageTaskRestart() : []) : resumableTaskIds;
        if (!body.resumeAfterRestart) relay.declineTaskRestart?.(recoveryManaged ? "RESTART_DISABLED" : "RESTART_LEGACY_CLIENT");
        relay.appExitScheduled = true;
        let triggered = false;
        const fire = async () => {
          if (triggered) return;
          triggered = true;
          try { await appUpdater.triggerRestart({ force: body.force === true }); }
          catch (error) {
            relay.appExitScheduled = false;
            try { relay.cancelTaskRestart?.(); }
            catch { relay.emitPersistenceHealth?.(); }
            relay.emitGlobal?.("scheduler-error", { code: error?.code || "APP_RESTART_FAILED" });
          }
        };
        res.once("finish", () => setImmediate(fire));
        const fallback = setTimeout(fire, 150);
        if (typeof fallback.unref === "function") fallback.unref();
        sendJson(res, 202, { ok: true, restarting: true, previousBootId: appUpdater.bootId,
          resumableTaskIds: acceptedIds, ...(recoveryManaged ? { recoveryManaged: true } : {}) });
        return;
      }
      if (method === "GET" && pathname === "/api/capabilities") {
        sendJson(res, 200, relay.applicationCapabilities());
        return;
      }
      if (await handleServiceRoutes(req, res, url, method, pathname, relay, streams.open)) return;
      if (method === "GET" && pathname === "/api/engines") {
        sendJson(res, 200, { engines: await relay.listEngines() });
        return;
      }
      if (method === "GET" && pathname === "/api/state") {
        if (url.searchParams.get("sessionSummary") === "1") {
          // Reopening a task tab requests a full preview in bootstrap itself.
          // Keep that contract even for clients without tail/backfill support.
          const state = await bootstrapSummary(relay, url.searchParams.get("previewSessionId"));
          await sendSessionView(req, res, state);
        } else sendJson(res, 200, await relay.bootstrapSnapshot());
        return;
      }
      if (method === "PATCH" && pathname === "/api/ui") {
        const body = await readJson(req);
        const uiKeys = body && typeof body === "object" && !Array.isArray(body) ? Object.keys(body) : [];
        const deferSeenOnly = uiKeys.length > 0 && uiKeys.every((k) => k === "seen");
        sendJson(res, 200, relay.setUi(body, deferSeenOnly ? { deferPersist: true } : undefined));
        return;
      }
      if (method === "POST" && pathname === "/api/sessions") {
        const body = await readJson(req);
        sendJson(res, 201, relay.createSession(body));
        return;
      }

      const fileGet = pathname.match(/^\/api\/files\/([^/]+)$/);
      if (method === "GET" && fileGet) {
        const fileId = decodeURIComponent(fileGet[1]);
        if (!/^a_[a-f0-9]{16}$/.test(fileId)) { sendJson(res, 404, { error: "附件不存在" }); return; }
        const video = url.searchParams.has("video");
        if (video && url.search !== "?video=1") { sendJson(res, 400, { error: "视频预览参数无效" }); return; }
        if (video || relay.files?.get(fileId)?.bytes > MAX_BUFFER_FILE) {
          await streamAttachment(req, res, relay.files, fileId, video);
          return;
        }
        const { rec, buf } = typeof relay.readFileAsync === "function"
          ? await relay.readFileAsync(fileId)
          : relay.readFile(fileId);
        const image = rec.kind === "image" && /^image\/(png|jpeg|webp)$/.test(rec.mime || "");
        const download = !image && rec.kind !== "text";
        const filename = attachmentDownloadName(rec);
        const etag = image && rec.sha256 ? `"${rec.sha256}"` : null;
        const headers = {
          ...BASE_SECURITY_HEADERS,
          "Cache-Control": image ? "private, max-age=3600, immutable" : "no-store",
          ...(etag ? { ETag: etag } : {}),
          "Cross-Origin-Resource-Policy": "same-origin",
          "Content-Disposition": download ? disposition("attachment", filename) : "inline",
        };
        if (etag && req.headers["if-none-match"] === etag) {
          res.writeHead(304, headers);
          res.end();
          return;
        }
        res.writeHead(200, {
          ...headers,
          "Content-Type": image ? rec.mime : download ? "application/octet-stream" : "text/plain; charset=utf-8",
          "Content-Length": buf.length,
        });
        res.end(buf);
        return;
      }

      const sessionEvents = pathname.match(/^\/api\/sessions\/([^/]+)\/events$/);
      if (method === "GET" && sessionEvents) {
        const session = relay.getSession(decodeURIComponent(sessionEvents[1]));
        const patch = url.searchParams.get("patch") === "1";
        const childPatch = url.searchParams.get("childPatch") === "1";
        const delta = url.searchParams.get("delta") === "1";
        const rawKnownRev = url.searchParams.get("knownRev");
        const knownRev = rawKnownRev != null && /^\d+$/.test(rawKnownRev) ? Number(rawKnownRev) : null;
        // `?patch=1`: the client can apply `session-patch` events (one changed
        // message) instead of receiving the whole session for every token.
        // `?delta=1`: sub-message incremental deltas (textAppend / dirty items)
        // instead of re-serializing the full streaming message on every flush.
        // `?knownRev=<n>`: when the client already holds this exact revision in
        // memory, skip re-serializing multi-megabyte session JSON on every switch.
        const indexed = delta && url.searchParams.get("indexed") === "1";
        const subscribe = sink => relay.subscribe(session.id, sink, { patch, childPatch, delta, indexed });
        if (patch && knownRev != null && Number.isSafeInteger(session.rev) && knownRev === session.rev) {
          streams.open(req, res, "session-unchanged", { type: "session-unchanged", id: session.id, rev: session.rev }, subscribe);
        } else {
          streams.open(req, res, "session", { type: "session", session }, subscribe);
        }
        return;
      }

      const sessionAtt = pathname.match(/^\/api\/sessions\/([^/]+)\/attachments$/);
      if (method === "POST" && sessionAtt) {
        if (String(req.headers["content-type"] || "").trim().toLowerCase() === "application/octet-stream") {
          if (url.search) { sendJson(res, 400, { error: "invalid_query" }); return; }
          await receiveAttachmentStream(req, res, relay, decodeURIComponent(sessionAtt[1]));
          return;
        }
        // Allow the Base64 envelope for a 25 MiB file. The store checks decoded sizes.
        const body = await readJson(req, 36 * 1024 * 1024, "请求内容过大，单个附件不能超过 25MB，原生图片不能超过 4MB");
        const meta = relay.addAttachment(decodeURIComponent(sessionAtt[1]), body, { deferPersist: true });
        sendJson(res, 201, meta);
        return;
      }
      const sessionAttOne = pathname.match(/^\/api\/sessions\/([^/]+)\/attachments\/([^/]+)$/);
      if (method === "DELETE" && sessionAttOne) {
        sendJson(res, 200, relay.removeAttachment(decodeURIComponent(sessionAttOne[1]), decodeURIComponent(sessionAttOne[2]), { deferPersist: true }));
        return;
      }

      const sessionMsg = pathname.match(/^\/api\/sessions\/([^/]+)\/messages$/);
      if (method === "POST" && sessionMsg) {
        const sessionId = decodeURIComponent(sessionMsg[1]);
        const msgSwitchSeqBefore = relay.store?.state?.sessions?.[sessionId]?.bindingSwitchSeq || 0;
        const body = await readJson(req);
        let extra = sendExtraFromBody(body);
        assertSessionTarget(relay, sessionId, body);
        requireModelCalls(relay);
        if (relay.isSwitchExecutionActive?.(sessionId)) {
          const err = new Error("当前对话正在切换模型，请等待切换完成后再发送");
          err.statusCode = 409;
          err.code = "SWITCH_IN_PROGRESS";
          throw err;
        }
        const seqAfterRead = relay.store?.state?.sessions?.[sessionId]?.bindingSwitchSeq || 0;
        if (seqAfterRead !== msgSwitchSeqBefore
          || (body && body.expectedBindingSwitchSeq != null && (!Number.isSafeInteger(body.expectedBindingSwitchSeq) || body.expectedBindingSwitchSeq !== seqAfterRead))) {
          const err = new Error("提交期间会话执行绑定已切换，请以当前绑定重新发送");
          err.statusCode = 409;
          err.code = "BINDING_SWITCHED_DURING_PREPARATION";
          throw err;
        }
        captureSubmittedDraft(relay.store?.state?.sessions?.[sessionId], extra, body?.text);
        relay.assertSessionProjectReady?.(relay.store?.state?.sessions?.[sessionId], true);
        if (relay.healLegacyNativeHistoryBinding) await prepareMetadataForResponse(res,
          () => relay.healLegacyNativeHistoryBinding(sessionId, extra && extra.engine));
        if (typeof relay.preparePiModelMetadata === "function") {
          extra = await prepareMetadataForResponse(res, signal => relay.preparePiModelMetadata(sessionId, {...extra, text: body && body.text}, {signal}));
          relay.assertPiMetadataIntake?.(extra);
        }
        if (relay.prepareImageInput) extra = await prepareMetadataForResponse(res,
          signal => relay.prepareImageInput(sessionId, {...extra, text: body && body.text}, {signal}));
        if (isAsyncFlag(body?.async) && relay.prepareSshSubmission) extra = await prepareMetadataForResponse(res,
          () => relay.prepareSshSubmission(sessionId, { text: body.text, ...extra }));
        if (isAsyncFlag(body?.async) && relay.prepareGroupCapabilities && (extra?.skillNames?.length || extra?.mcpServerNames?.length)) {
          await prepareMetadataForResponse(res, () => relay.prepareGroupCapabilities(sessionId, { ...extra, text: body.text }));
        }
        if (isAsyncFlag(body?.async) && typeof relay.prepareAttachmentBuffers === "function") {
          extra = await prepareMetadataForResponse(res, signal => relay.prepareAttachmentBuffers(sessionId, extra, attachmentScope(res, signal)));
        }
        if (relay.isSwitchExecutionActive?.(sessionId)) {
          const err = new Error("当前对话正在切换模型，请等待切换完成后再发送");
          err.statusCode = 409;
          err.code = "SWITCH_IN_PROGRESS";
          throw err;
        }
        if ((relay.store?.state?.sessions?.[sessionId]?.bindingSwitchSeq || 0) !== msgSwitchSeqBefore) {
          const err = new Error("准备发送期间会话执行绑定已切换，请以当前绑定重新发送");
          err.statusCode = 409;
          err.code = "BINDING_SWITCHED_DURING_PREPARATION";
          throw err;
        }
        const effectiveText = extra && extra[SPACE_PREPARED] ? extra.text : (body && body.text);
        checkSubmissionWindow(res);
        if (isAsyncFlag(body && body.async)) {
          requireModelCalls(relay);
          const enqueueBody = {
            ...extra,
            sessionId,
            text: effectiveText,
            clearDraft: !extra.keepDraft,
          };
          const task = relay.enqueueTask(enqueueBody);
          sendJson(res, 202, { task });
          return;
        }
        const session = await relay.send(sessionId, effectiveText, extra);
        sendJson(res, 200, session);
        return;
      }

      const handoffPreview = pathname.match(/^\/api\/sessions\/([^/]+)\/handoff\/preview$/);
      if (method === "POST" && handoffPreview) {
        const body = await readJson(req);
        const sessionId = decodeURIComponent(handoffPreview[1]);
        await relay.prepareHandoffCapabilities?.(sessionId, body);
        sendJson(res, 200, relay.previewHandoff(sessionId, body));
        return;
      }
      const handoffRun = pathname.match(/^\/api\/sessions\/([^/]+)\/handoff$/);
      if (method === "POST" && handoffRun) {
        const body = await readJson(req);
        const session = await prepareMetadataForResponse(res, signal => relay.handoff(decodeURIComponent(handoffRun[1]), body,
          {signal, beforeEnqueue: () => checkSubmissionWindow(res)}),
          {preparationOnly: Object.prototype.hasOwnProperty.call(body || {}, "toEngine"), commits: true});
        sendJson(res, Object.prototype.hasOwnProperty.call(body || {}, "toEngine") ? 202 : 200, session);
        return;
      }

      // Continue a Pi conversation under its model source as edited since (explicit user action).
      const piSourceRebind = pathname.match(/^\/api\/sessions\/([^/]+)\/pi-source\/rebind$/);
      if (method === "POST" && piSourceRebind) {
        const body = await readJson(req, 1024);
        sendJson(res, 200, await relay.rebindPiSource(decodeURIComponent(piSourceRebind[1]), body || {}));
        return;
      }

      const switchExecution = pathname.match(/^\/api\/sessions\/([^/]+)\/switch-execution$/);
      if (switchExecution) {
        const sid = decodeURIComponent(switchExecution[1]);
        if (method === "GET") {
          sendJson(res, 200, relay.getSwitchExecutionStatus(sid));
          return;
        }
        if (method === "POST") {
          const body = await readJson(req, 16384);
          sendJson(res, 200, await relay.switchExecutionBinding(sid, body || {}));
          return;
        }
      }
      const switchExecutionCancel = pathname.match(/^\/api\/sessions\/([^/]+)\/switch-execution\/cancel$/);
      if (method === "POST" && switchExecutionCancel) {
        const body = await readJson(req, 1024);
        sendJson(res, 200, await relay.cancelSwitchExecution(decodeURIComponent(switchExecutionCancel[1]), body || {}));
        return;
      }

      const deliveryStatus = pathname.match(/^\/api\/sessions\/([^/]+)\/delivery-status$/);
      if (method === "GET" && deliveryStatus) {
        sendJson(res, 200, relay.reconcileDelivery(decodeURIComponent(deliveryStatus[1]), Object.fromEntries(url.searchParams)));
        return;
      }

      const sessionSteer = pathname.match(/^\/api\/sessions\/([^/]+)\/steer$/);
      if (method === "POST" && sessionSteer) {
        const body = await readJson(req);
        sendJson(res, 200, await relay.steer(decodeURIComponent(sessionSteer[1]), body));
        return;
      }
      const sessionSteerResolve = pathname.match(/^\/api\/sessions\/([^/]+)\/steer\/resolve$/);
      if (method === "POST" && sessionSteerResolve) {
        sendJson(res, 200, relay.resolveSteerDelivery(decodeURIComponent(sessionSteerResolve[1]), await readJson(req)));
        return;
      }

      const sessionStop = pathname.match(/^\/api\/sessions\/([^/]+)\/stop$/);
      if (method === "POST" && sessionStop) {
        const body = await readJson(req);
        const sessionId = decodeURIComponent(sessionStop[1]);
        assertSessionTarget(relay, sessionId, body);
        const stopOpts = {};
        if (body && typeof body === "object") {
          if (typeof body.expectedTaskId === "string" && body.expectedTaskId.trim() && body.expectedTaskId.length <= 160) {
            stopOpts.expectedTaskId = body.expectedTaskId.trim();
          }
          if (Array.isArray(body.expectedTaskIds)) {
            const ids = body.expectedTaskIds.filter((id) => typeof id === "string" && id.trim() && id.length <= 160).slice(0, 64);
            if (ids.length) stopOpts.expectedTaskIds = ids;
          }
          if (typeof body.laneSessionId === "string" && body.laneSessionId.trim() && body.laneSessionId.length <= 160) {
            stopOpts.targetLaneSessionId = body.laneSessionId.trim();
          }
        }
        const result = Object.keys(stopOpts).length ? await relay.stop(sessionId, stopOpts) : await relay.stop(sessionId);
        sendJson(res, 200, result);
        return;
      }

      // The user's explicit "this run is over" for an attempt whose native end
      // was never observed (engine process lost, or the service restarted).
      const sessionExecutionEnded = pathname.match(/^\/api\/sessions\/([^/]+)\/execution-ended$/);
      if (method === "POST" && sessionExecutionEnded) {
        const body = await readJson(req, 1024);
        const sessionId = decodeURIComponent(sessionExecutionEnded[1]);
        assertSessionTarget(relay, sessionId, body);
        sendJson(res, 200, await relay.confirmExecutionEnded(sessionId));
        return;
      }

      const sessionInteraction = pathname.match(/^\/api\/sessions\/([^/]+)\/interactions\/([^/]+)$/);
      if (method === "POST" && sessionInteraction) {
        const body = await readJson(req);
        const card = relay.respondInteractionRequest(
          decodeURIComponent(sessionInteraction[1]), decodeURIComponent(sessionInteraction[2]), body
        );
        sendJson(res, 200, card);
        return;
      }

      const sessionUserInput = pathname.match(/^\/api\/sessions\/([^/]+)\/user-inputs\/([^/]+)$/);
      if (method === "POST" && sessionUserInput) {
        const body = await readJson(req);
        const card = relay.respondUserInput(
          decodeURIComponent(sessionUserInput[1]), decodeURIComponent(sessionUserInput[2]), body
        );
        sendJson(res, 200, card);
        return;
      }

      const sessionAppr = pathname.match(/^\/api\/sessions\/([^/]+)\/approvals\/([^/]+)$/);
      if (method === "POST" && sessionAppr) {
        const body = await readJson(req);
        const card = relay.respondApproval(
          decodeURIComponent(sessionAppr[1]),
          decodeURIComponent(sessionAppr[2]),
          body && Object.prototype.hasOwnProperty.call(body, "optionId")
            ? (Object.prototype.hasOwnProperty.call(body, "decision") ? { optionId: body.optionId, decision: body.decision } : { optionId: body.optionId })
            : body && body.decision
        );
        sendJson(res, 200, card);
        return;
      }

      const sessionIntegrations = pathname.match(/^\/api\/sessions\/([^/]+)\/integrations$/);
      if (method === "GET" && sessionIntegrations) {
        sendJson(res, 200, await relay.sessionIntegrations(decodeURIComponent(sessionIntegrations[1])));
        return;
      }

      const sessionOne = pathname.match(/^\/api\/sessions\/([^/]+)$/);
      if (sessionOne) {
        const id = decodeURIComponent(sessionOne[1]);
        if (method === "GET") {
          await sendSession(req, res, relay, id, url.searchParams);
          return;
        }
        if (method === "PATCH") {
          const body = await readJson(req);
          if (body && Object.hasOwn(body, "expectedMemberModel")) {
            assertMemberModelTarget(relay, id, body);
            delete body.expectedMemberModel;
          }
          const patchKeys = body && typeof body === "object" && !Array.isArray(body) ? Object.keys(body) : [];
          const deferEphemeral = patchKeys.length > 0 && patchKeys.every((k) => k === "unread" || k === "scrollTop" || k === "draft");
          const updated = relay.patchSession(id, body, deferEphemeral ? { deferPersist: true } : undefined);
          const compactAllowed = new Set(["unread", "scrollTop", "draft", "pinned", "memberModels", "model", "effort", "sourceConnectionId", "sourceConnectionRevision"]);
          if (url.searchParams.get("compact") === "1"
            && patchKeys.length > 0
            && patchKeys.every((k) => compactAllowed.has(k))) {
            sendJson(res, 200, {
              id: updated.id,
              rev: updated.rev,
              updatedAt: updated.updatedAt,
              draft: updated.draft,
              unread: updated.unread,
              scrollTop: updated.scrollTop,
              pinned: updated.pinned,
              model: updated.model ?? null,
              effort: updated.effort ?? null,
              sourceConnectionId: updated.sourceConnectionId ?? null,
              sourceConnectionRevision: updated.sourceConnectionRevision ?? null,
              enginePrefs: updated.enginePrefs || null,
              memberModels: updated.memberModels || null,
              compact: true,
            });
            return;
          }
          sendJson(res, 200, updated);
          return;
        }
      }

      if (method === "GET") {
        await servePublicFile(req, res, publicDir, pathname, staticCache);
        return;
      }

      send(res, 404, "not found");
    } catch (err) {
      if (res.destroyed || res.headersSent) { if (!res.destroyed) res.destroy(); return; }
      // A path segment that is not valid percent-encoding is the caller's
      // mistake, not a server fault.
      if (err instanceof URIError && !(err && err.statusCode)) { sendJson(res, 400, { error: "请求地址无效" }); return; }
      const status = err && err.statusCode ? err.statusCode : 500;
      sendJson(res, status, {
        error: typeof err?.message === "string" && err.message ? err.message : String(err),
        ...(err?.code === "SUBMISSION_PREPARATION_TIMEOUT" || err?.code === "SUBMISSION_PREPARATION_CANCELLED"
          ? { code: err.code, accepted: false, taskCreated: false, receiptUnknown: false } : {}),
        ...(err && err.code === "PROJECT_FILE_RESOLUTION" ? { code: err.code, fileResolution: err.fileResolution } : {}),
        ...(["SSH_HOST_NOT_FOUND", "SSH_HOST_AMBIGUOUS", "SSH_TARGET_CHANGED", "SWARM_MEMBER_REQUIRED",
          "SESSION_BODY_UNAVAILABLE", "PLUGIN_COMMAND_CHANGED", "PLUGIN_COMMAND_AMBIGUOUS",
          "PLUGIN_COMMAND_UNAVAILABLE", "PLUGIN_COMMAND_CONFLICT", "PROJECT_PATH_UNAVAILABLE", "PROJECT_PATH_REPLACED"].includes(err?.code) ? { code: err.code } : {}),
        ...(err && ["BINDING_SWITCHED_DURING_PREPARATION", "SWITCH_IN_PROGRESS", "SWITCH_VERSION_CONFLICT", "REBIND_VERSION_CONFLICT", "TEAM_SPACE_DELETED", "MODEL_UNAVAILABLE", "TEAM_MODEL_NOT_LISTED"].includes(err.code)
          ? {
            code: err.code,
            ...(err.currentRevision != null ? { currentRevision: err.currentRevision } : {}),
            ...(err.targetRevision != null ? { targetRevision: err.targetRevision } : {}),
          }
          : {}),
        ...(err && (err.code === "MODEL_DISCOVERY_CLEANUP_REQUIRED" || err.code === "MODEL_DISCOVERY_CLEANUP_FAILED")
          ? {
            code: err.code,
            accepted: false,
            taskCreated: false,
            receiptUnknown: false,
            ...(err.engineId ? { engineId: err.engineId } : {}),
            cleanupEndpoint: err.cleanupEndpoint || "/api/runtimes/cleanup-temporary",
          }
          : {}),
        ...(err && err.errorInfo ? { errorInfo: normalizeErrorInfo(err.errorInfo) } : {}),
        ...(err && err.code === "STEER_DELIVERY_UNKNOWN" ? { code: "STEER_DELIVERY_UNKNOWN", deliveryState: "unknown" } : {}),
        ...(err && err.code === "STEER_TURN_CLOSED" ? { code: "STEER_TURN_CLOSED" } : {}),
        ...(err && (err.deliveryState === "accepted" || err.nativeAccepted === true)
          ? {
            deliveryState: "accepted",
            nativeAccepted: true,
            ...(err.delivery ? { delivery: err.delivery } : {}),
            ...(err.steerMessage ? { message: err.steerMessage } : {}),
            ...(err.task ? { task: err.task } : {}),
          }
          : (err && err.deliveryState === "rejected"
            ? {
              deliveryState: "rejected",
              nativeAccepted: false,
              ...(err.delivery ? { delivery: err.delivery } : {}),
              ...(err.task ? { task: err.task } : {}),
            }
            : {})),
        ...(err && /^STORE_(?:DURABILITY_FAILED|NOT_READY|WRITES_DISCARDED|CLOSED|OWNERSHIP_LOST)$/.test(err.code || "") ? { code: err.code, persistence: relay.persistenceHealth?.() } : {}),
        ...(err && err.code === "REVERT_PERSISTENCE_UNCONFIRMED" ? { code: err.code, recoveryId: err.recoveryId, revision: err.revision, taskId: err.taskId, sessionId: err.sessionId } : {}),
        ...(err && err.fallback ? { fallback: err.fallback } : {}),
        ...(err && Array.isArray(err.conflicts) ? { conflicts: err.conflicts } : {}),
        ...(err && Array.isArray(err.recoveryFiles) ? { recoveryFiles: err.recoveryFiles } : {}),
      });
    }
  });

  server.once("listening", () => { if (!noModelCalls) relay.startTaskRecovery?.(); });
  server.once("listening", () => {
    if (!relay?.store?.dataDir || !fs.existsSync(path.join(relay.store.dataDir, "remote-control", "connection.json"))) return;
    // The manager revalidates opt-in and sharing scope. LAN always needs an explicit start.
    getRemoteControl().then(manager => manager.restore()).catch(() => {
      if (!remoteClosing) console.warn("remote_startup_failed");
    });
  });
  server.on("upgrade", (req, socket, head) => {
    try {
      if (remoteClosing || req.url !== "/api/voice/stream") {
        socket.on("error", () => socket.destroy());
        return require("./voice-stream").rejectUpgrade(socket, remoteClosing ? 503 : 404);
      }
      if (authToken && !isAuthorizedRequest(req)) {
        socket.on("error", () => socket.destroy());
        return require("./voice-stream").rejectUpgrade(socket, 401);
      }
      getVoice().upgrade(req, socket, head);
    } catch (error) {
      // Unlike HTTP requests, upgrade callbacks have no outer error handler.
      // An unavailable speech module must not crash the whole host.
      socket.once("error", () => socket.destroy());
      socket.destroy(error);
    }
  });
  const closeServer = server.close.bind(server);
  let remoteClosePromise;
  server.closeRemoteControl = function closeRemoteControl() {
    remoteClosing = true;
    if (!remoteClosePromise) remoteClosePromise = Promise.all([remoteControl?.close(), lanControl?.close()]);
    return remoteClosePromise;
  };
  server._staticCache = staticCache;
  server.issueAuthBootstrapCode = issueAuthBootstrapCode;
  server.close = function closeWithRemote(callback) {
    remoteClosing = true;
    bootstrapCodes.clear();
    streams.close();
    relay?.managedBrowser?.desktop?.disconnect();
    staticCache.clear();
    const extDispose = extensionsHost ? Promise.resolve().then(() => extensionsHost.dispose()) : null;
    if (!remoteControl && !lanControl && !voice?.active && !extDispose) return closeServer(callback);
    Promise.all([
      remoteControl || lanControl ? server.closeRemoteControl() : null,
      voice?.active ? voice.close() : null,
      extDispose,
    ]).then(() => closeServer(callback), error => {
      closeServer(closeError => { if (typeof callback === "function") callback(closeError || error); });
    });
    return server;
  };
  return server;
}

module.exports = {
  createAppServer,
  isAllowedRequest,
  isSameOriginWrite,
  isLocalHostname,
  readJson,
  sendExtraFromBody,
  disposition,
};
