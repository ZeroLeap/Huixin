"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { ensureDir, sha256Buffer } = require("../../probes/lib/files");
const { assertInsideAuthorized } = require("../../probes/lib/paths");
const { classify, MAX_BUFFER_FILE } = require("./attachments");
const { newId, touchSession } = require("./store");

const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  ".svn",
  ".hg",
  "vendor",
  "dist",
  "build",
  "coverage",
  "__pycache__",
  ".venv",
  "venv",
  ".artifacts",
  ".mh-local-app",
  ".next",
  "target",
  ".cache",
  ".turbo",
  ".yarn",
  ".pnpm-store",
  ".idea",
  ".vscode",
]);

const DEFAULT_LIMITS = {
  maxFiles: 2000,
  maxDepth: 16,
  maxHashBytes: 4 * 1024 * 1024,
  maxCaptureTotal: 12 * 1024 * 1024,
  maxWalkMs: 2000,
  maxDiffLines: 4000,
  maxBaselineText: 200 * 1024,
  maxBaselineTotal: 64 * 1024 * 1024,
  maxBlobBytes: 2 * 1024 * 1024 * 1024,
  maxBlobAgeMs: 30 * 24 * 60 * 60 * 1000,
};

const DAY_MS = 24 * 60 * 60 * 1000;
const HASH_RE = /^[a-f0-9]{64}$/;
const DIFF_BLOB_THRESHOLD = 2048;
const DIFF_CACHE_MAX = 128;

function fail(status, message) {
  const err = new Error(message);
  err.statusCode = status;
  return err;
}

function posixRel(rel) {
  return String(rel || "").replace(/\\/g, "/");
}

function samePath(a, b) {
  const left = path.resolve(a);
  const right = path.resolve(b);
  return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function lexicalInside(root, target) {
  const rel = path.relative(root, target);
  return rel === "" || (!rel.startsWith(`..${path.sep}`) && rel !== ".." && !path.isAbsolute(rel));
}

// Check every existing component: realpath alone permits links that point back
// into the project, while a deleted file can also have several missing parents.
function inspectProjectPath(root, rawRel) {
  if (!root || !path.isAbsolute(root) || typeof rawRel !== "string" || !rawRel || /[\0:]/.test(rawRel)
    || path.isAbsolute(rawRel) || path.win32.isAbsolute(rawRel)) {
    return { ok: false, note: "路径不在项目内" };
  }
  const rel = posixRel(rawRel);
  const parts = rel.split("/");
  if (parts.some((part) => !part || part === "." || part === "..")) {
    return { ok: false, note: "路径不在项目内" };
  }
  const project = path.resolve(root);
  const abs = path.resolve(project, ...parts);
  if (!lexicalInside(project, abs) || samePath(project, abs)) return { ok: false, note: "路径不在项目内" };
  let cursor = project;
  let lastExisting = project;
  let missing = false;
  let stat = null;
  try {
    const rootStat = fs.lstatSync(project);
    if (rootStat.isSymbolicLink()) return { ok: false, note: "项目路径是符号链接" };
    if (!rootStat.isDirectory()) return { ok: false, note: "项目路径不是目录" };
    const rootInside = assertInsideAuthorized(project, project);
    if (!rootInside.ok) return { ok: false, note: "项目路径无法验证" };
    for (let i = 0; i < parts.length; i += 1) {
      cursor = path.join(cursor, parts[i]);
      if (missing) continue;
      try { stat = fs.lstatSync(cursor); } catch (err) {
        if (err.code !== "ENOENT") return { ok: false, note: `无法检查路径：${err.code || "err"}` };
        missing = true;
        stat = null;
        continue;
      }
      if (stat.isSymbolicLink()) return { ok: false, note: "是符号链接", abs, stat };
      if (i < parts.length - 1 && !stat.isDirectory()) return { ok: false, note: "父路径不是目录", abs, stat };
      const inside = assertInsideAuthorized(project, cursor);
      if (!inside.ok) return { ok: false, note: "路径不在项目内", abs, stat };
      lastExisting = cursor;
    }
    if (missing) {
      const next = path.join(lastExisting, parts[path.relative(project, lastExisting).split(path.sep).filter(Boolean).length]);
      if (!assertInsideAuthorized(project, next, { create: true }).ok) return { ok: false, note: "路径不在项目内", abs };
    }
    return { ok: true, abs, rel, exists: !missing, stat: missing ? null : stat };
  } catch (err) {
    return { ok: false, note: `项目路径无法检查：${err.code || "err"}`, abs };
  }
}

function readProjectBytes(root, rel, maxBytes) {
  const checked = inspectProjectPath(root, rel);
  if (!checked.ok) throw fail(400, checked.note);
  if (!checked.exists || !checked.stat.isFile()) throw fail(400, "文件不存在或不是普通文件");
  if (checked.stat.size > maxBytes) throw fail(400, `文件超过 ${Math.ceil(maxBytes / 1024 / 1024)}MB`);
  let fd;
  try {
    fd = fs.openSync(checked.abs, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > maxBytes || stat.dev !== checked.stat.dev || stat.ino !== checked.stat.ino) {
      throw fail(400, "文件在读取时发生变化，未保存内容");
    }
    const buf = Buffer.alloc(stat.size);
    let read = 0;
    while (read < buf.length) {
      const n = fs.readSync(fd, buf, read, buf.length - read, read);
      if (!n) throw fail(400, "文件在读取时发生变化，未保存内容");
      read += n;
    }
    const end = fs.fstatSync(fd);
    const again = inspectProjectPath(root, rel);
    if (!again.ok || !again.exists || end.size !== stat.size || end.mtimeMs !== stat.mtimeMs
      || again.stat.dev !== end.dev || again.stat.ino !== end.ino) {
      throw fail(400, "文件在读取时发生变化，未保存内容");
    }
    return buf;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function atomicWrite(abs, buf) {
  const temp = path.join(path.dirname(abs), `.relay-${crypto.randomBytes(12).toString("hex")}.tmp`);
  try {
    fs.writeFileSync(temp, buf, { flag: "wx" });
    fs.renameSync(temp, abs);
  } finally {
    try { fs.unlinkSync(temp); } catch (err) { if (err.code !== "ENOENT") throw err; }
  }
}

function looksText(name, buf) {
  const cls = classify(name, "");
  if (cls.kind === "text") return true;
  if (cls.kind === "image" || cls.mime !== "application/octet-stream") return false;
  if (!buf || buf.includes(0)) return false;
  const sample = buf.slice(0, Math.min(buf.length, 4096)).toString("utf8");
  const bad = (sample.match(/\uFFFD/g) || []).length;
  return bad <= 2;
}

function unifiedDiff(rel, oldText, newText, maxLines) {
  const a = String(oldText || "").split("\n");
  const b = String(newText || "").split("\n");
  if (a.length + b.length > maxLines) {
    return null;
  }
  const lines = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      lines.push(` ${a[i]}`);
      i += 1;
      j += 1;
      continue;
    }
    const ni = a.indexOf(b[j], i);
    const nj = b.indexOf(a[i], j);
    if (ni !== -1 && (nj === -1 || ni - i <= nj - j)) {
      while (i < ni) {
        lines.push(`-${a[i]}`);
        i += 1;
      }
    } else if (nj !== -1) {
      while (j < nj) {
        lines.push(`+${b[j]}`);
        j += 1;
      }
    } else {
      lines.push(`-${a[i]}`);
      lines.push(`+${b[j]}`);
      i += 1;
      j += 1;
    }
  }
  while (i < a.length) {
    lines.push(`-${a[i]}`);
    i += 1;
  }
  while (j < b.length) {
    lines.push(`+${b[j]}`);
    j += 1;
  }
  return `--- a/${rel}\n+++ b/${rel}\n${lines.join("\n")}`;
}

function definedOptions(raw) {
  const out = {};
  for (const [key, value] of Object.entries(raw || {})) {
    if (value !== undefined) out[key] = value;
  }
  return out;
}

function snapshotProject(root, options) {
  // Synchronous callers use the same verifier without any suspension points.
  return snapshotSteps(root, options, false).next().value;
}

function* snapshotSteps(root, options, cooperative) {
  const opts = { ...DEFAULT_LIMITS, ...definedOptions(options) };
  const skipAbs = new Set((opts.skipAbsPaths || []).map((p) => path.resolve(p)));
  const files = Object.create(null);
  let truncated = false;
  let truncationReason = "";
  let counted = 0;
  const started = Date.now();
  let sliceUntil = performance.now() + 6;
  let remaining = 64;
  const resolvedRoot = path.resolve(root);
  const appDataComponent = (name) => process.platform === "win32"
    ? name.toLowerCase() === ".mh-local-app" : name === ".mh-local-app";
  // MH may be asked to work on its own source project. Its persistent state,
  // credential blobs and browser profile are runtime data, never task artifacts.
  // Also refuse selecting a subdirectory of that reserved data as the project.
  if (resolvedRoot.split(path.sep).some(appDataComponent)) {
    return { root: resolvedRoot, files, truncated: true,
      truncationReason: "application-data-project", capturedAt: new Date().toISOString() };
  }

  function mark(reason) {
    truncated = true;
    truncationReason = truncationReason || reason;
  }

  function shouldSkipDir(abs, name) {
    if (SKIP_DIRS.has(name)) return true;
    const resolved = path.resolve(abs);
    for (const skip of skipAbs) {
      // A test/project can be under dataDir; skip the data directory only when
      // it is inside this project, rather than excluding every child of it.
      if (!lexicalInside(resolvedRoot, skip)) continue;
      if (samePath(resolved, skip)) return true;
      const rel = path.relative(skip, resolved);
      if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) return true;
    }
    return false;
  }

  function readVerifiedWalkFile(abs, expectedStat, maxBytes) {
    let fd;
    try {
      fd = fs.openSync(abs, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.size > maxBytes || stat.dev !== expectedStat.dev || stat.ino !== expectedStat.ino) {
        throw fail(400, "文件在读取时发生变化，未保存内容");
      }
      const buf = Buffer.alloc(stat.size);
      let read = 0;
      while (read < buf.length) {
        const n = fs.readSync(fd, buf, read, buf.length - read, read);
        if (!n) throw fail(400, "文件在读取时发生变化，未保存内容");
        read += n;
      }
      const end = fs.fstatSync(fd);
      const again = fs.lstatSync(abs);
      if (again.isSymbolicLink() || !again.isFile() || end.size !== stat.size || end.mtimeMs !== stat.mtimeMs
        || again.dev !== end.dev || again.ino !== end.ino) {
        throw fail(400, "文件在读取时发生变化，未保存内容");
      }
      return buf;
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  }

  function* walk(dir, depth, relBase, parents) {
    if (truncated) return;
    if (Date.now() - started > opts.maxWalkMs) {
      mark("time");
      return;
    }
    if (depth > opts.maxDepth) {
      mark("depth");
      return;
    }
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      mark(`unreadable-directory:${err.code || "err"}`);
      return;
    }
    for (const entry of entries) {
      if (truncated) return;
      // Suspend only between entries, never between verifying, reading and
      // pinning a file. A callback may have replaced an ancestor while paused.
      if (cooperative && (remaining === 0 || performance.now() >= sliceUntil)) {
        yield;
        remaining = 64;
        sliceUntil = performance.now() + 6;
        try {
          for (const [abs, prior] of parents) {
            const current = fs.lstatSync(abs);
            if (!current.isDirectory() || current.isSymbolicLink() || current.dev !== prior.dev
              || current.ino !== prior.ino || current.mtimeMs !== prior.mtimeMs) {
              mark("directory-changed");
              return;
            }
          }
        } catch (err) {
          mark(`unreadable-directory:${err.code || "err"}`);
          return;
        }
      }
      remaining -= 1;
      // A flat directory may exhaust the budget without another recursive walk.
      if (Date.now() - started > opts.maxWalkMs) { mark("time"); return; }
      if (entry.name === "." || entry.name === "..") continue;
      // Skip before stat/read so a reserved-directory symlink is not captured
      // as an artifact either. Windows path names are case-insensitive.
      if (appDataComponent(entry.name)) continue;
      const rel = posixRel(relBase ? `${relBase}/${entry.name}` : entry.name);
      const abs = path.join(dir, entry.name);
      let lstat;
      try {
        lstat = fs.lstatSync(abs);
      } catch (err) {
        mark(`unreadable-entry:${err.code || "err"}`);
        continue;
      }
      if (lstat.isSymbolicLink()) {
        counted += 1;
        if (counted > opts.maxFiles) { mark("file-count"); return; }
        let link = "";
        try { link = fs.readlinkSync(abs); } catch (_) {}
        files[rel] = { rel, bytes: lstat.size, sha256: null, skipped: "symlink", content: null, link };
        continue;
      }
      if (lstat.isDirectory()) {
        const inside = assertInsideAuthorized(resolvedRoot, abs);
        if (!inside.ok) {
          mark("unauthorized-entry");
          files[rel] = { rel, bytes: lstat.size, sha256: null, skipped: "outside-project", content: null };
          continue;
        }
        if (shouldSkipDir(abs, entry.name)) continue;
        yield* walk(abs, depth + 1, rel, [...parents, [abs, lstat]]);
        continue;
      }
      if (!lstat.isFile()) continue;
      if (!lexicalInside(resolvedRoot, abs)) {
        mark("unauthorized-entry");
        files[rel] = { rel, bytes: lstat.size, sha256: null, skipped: "outside-project", content: null };
        continue;
      }
      counted += 1;
      if (counted > opts.maxFiles) {
        mark("file-count");
        return;
      }
      const rec = {
        rel, bytes: lstat.size, sha256: null, skipped: null, content: null,
        mtimeMs: lstat.mtimeMs, ctimeMs: lstat.ctimeMs, beforeBlob: false,
      };
      try {
        if (lstat.size > opts.maxHashBytes) {
          rec.skipped = "too-large";
        } else {
          const statCache = opts.statCache instanceof Map ? opts.statCache : null;
          const cached = statCache && statCache.get(abs);
          const mtimeSafe = (started - Math.max(lstat.mtimeMs, lstat.ctimeMs)) > 2000;
          const cacheHit = Boolean(cached
            && mtimeSafe
            && cached.dev === lstat.dev
            && cached.ino === lstat.ino
            && cached.size === lstat.size
            && cached.mtimeMs === lstat.mtimeMs
            && cached.ctimeMs === lstat.ctimeMs
            && (!opts.canReuseCached || opts.canReuseCached(cached)));
          if (cacheHit) {
            rec.bytes = cached.bytes;
            rec.sha256 = cached.sha256;
            rec.content = cached.content;
            if (typeof opts.onCachedFile === "function") opts.onCachedFile(rec);
          } else {
            const buf = readVerifiedWalkFile(abs, lstat, opts.maxHashBytes);
            rec.bytes = buf.length;
            rec.sha256 = sha256Buffer(buf);
            if (looksText(entry.name, buf) && buf.length <= opts.maxBaselineText) {
              rec.content = buf.toString("utf8");
            }
            if (typeof opts.onFile === "function") opts.onFile(rec, buf);
            if (statCache) {
              if (statCache.size >= 10000) statCache.clear();
              statCache.set(abs, {
                dev: lstat.dev, ino: lstat.ino, size: lstat.size,
                mtimeMs: lstat.mtimeMs, ctimeMs: lstat.ctimeMs,
                bytes: rec.bytes, sha256: rec.sha256, content: rec.content,
              });
            }
          }
        }
      } catch (err) {
        rec.skipped = `unreadable:${err.code || "err"}`;
        mark(rec.skipped);
      }
      files[rel] = rec;
    }
  }

  let rootStat = null;
  try { rootStat = fs.lstatSync(resolvedRoot); } catch (_) {}
  if (!rootStat || !rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    return {
      root: resolvedRoot,
      files,
      truncated: true,
      truncationReason: rootStat && rootStat.isSymbolicLink() ? "symlink-project" : "missing-project",
      capturedAt: new Date().toISOString(),
    };
  }
  yield* walk(resolvedRoot, 0, "", [[resolvedRoot, rootStat]]);
  return {
    root: resolvedRoot,
    files,
    truncated,
    truncationReason,
    capturedAt: new Date().toISOString(),
  };
}

function diffSnapshots(before, after) {
  const added = [];
  const removed = [];
  const modified = [];
  const beforeFiles = (before && before.files) || {};
  const afterFiles = (after && after.files) || {};
  for (const rel of Object.keys(afterFiles)) {
    // An omitted path in a partial scan is unobserved, not proven absent.
    if (!beforeFiles[rel]) { if (before && !before.truncated) added.push(rel); }
    else if (
      beforeFiles[rel].sha256 !== afterFiles[rel].sha256
      || beforeFiles[rel].bytes !== afterFiles[rel].bytes
      || beforeFiles[rel].skipped !== afterFiles[rel].skipped
      || beforeFiles[rel].link !== afterFiles[rel].link
      || ((beforeFiles[rel].skipped || afterFiles[rel].skipped) && (
        beforeFiles[rel].mtimeMs !== afterFiles[rel].mtimeMs
        || beforeFiles[rel].ctimeMs !== afterFiles[rel].ctimeMs
      ))
    ) {
      modified.push(rel);
    }
  }
  for (const rel of Object.keys(beforeFiles)) {
    if (!afterFiles[rel] && after && !after.truncated) removed.push(rel);
  }
  return {
    added,
    removed,
    modified,
    changed: added.length + removed.length + modified.length > 0,
  };
}

function artifactDir(dataDir) {
  return path.join(dataDir, "artifacts");
}

function publicArtifact(rec) {
  if (!rec) return null;
  return {
    id: rec.id,
    sessionId: rec.sessionId,
    taskId: rec.taskId || null,
    messageId: rec.messageId || null,
    path: rec.path,
    relPath: rec.relPath,
    name: rec.name,
    mime: rec.mime,
    kind: rec.kind,
    bytes: rec.bytes,
    sha256: rec.sha256,
    beforeSha256: rec.beforeSha256 || null,
    beforeBlob: Boolean(rec.beforeBlob),
    afterSha256: rec.afterSha256 || null,
    revertable: rec.revertable === true,
    revertNote: rec.revertNote || (rec.revertable === undefined ? "旧产物没有保存撤销基线" : ""),
    action: rec.action,
    diff: rec.diff || null,
    truncated: Boolean(rec.truncated),
    note: rec.note || "",
    deleted: rec.action === "deleted",
    createdAt: rec.createdAt,
    preview: rec.action === "deleted" ? null : `/api/artifacts/${rec.id}/content`,
  };
}

function createArtifactService(relay, options) {
  const opts = { ...DEFAULT_LIMITS, ...definedOptions(options) };
  const store = relay.store;
  const files = relay.files;
  const dataDir = store.dataDir;
  ensureDir(artifactDir(dataDir));
  if (!store.state.artifacts || typeof store.state.artifacts !== "object") store.state.artifacts = {};
  const blobRoot = path.join(artifactDir(dataDir), "blobs");
  const pendingBaselines = new Map();
  const statCache = new Map();
  const diffCache = new Map();
  const now = typeof opts.now === "function" ? opts.now : (typeof relay.now === "function" ? () => relay.now() : Date.now);
  const setTimer = opts.setTimeout || setTimeout;
  const clearTimer = opts.clearTimeout || clearTimeout;
  const setDaily = opts.setInterval || setInterval;
  const clearDaily = opts.clearInterval || clearInterval;
  let startupTimer = null;
  let dailyTimer = null;
  let gcPromise = null;
  let gcProtected = null;
  let scanTail = null;
  let closed = false;

  function nowMs() {
    const value = now();
    const ms = value instanceof Date ? value.getTime() : (typeof value === "string" ? Date.parse(value) : Number(value));
    return Number.isFinite(ms) ? ms : Date.now();
  }

  function nowIso() { return new Date(nowMs()).toISOString(); }

  function checkStorageDirectory(abs, create) {
    const root = artifactDir(dataDir);
    if (!lexicalInside(root, abs)) throw fail(400, "块存储路径无效");
    const parts = path.relative(root, abs).split(path.sep).filter(Boolean);
    let cursor = root;
    for (const part of [null, ...parts]) {
      if (part) cursor = path.join(cursor, part);
      let stat;
      try { stat = fs.lstatSync(cursor); } catch (err) {
        if (err.code !== "ENOENT" || !create) throw err;
        fs.mkdirSync(cursor);
        stat = fs.lstatSync(cursor);
      }
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw fail(400, "块存储路径是符号链接或不是目录");
    }
  }

  function blobPath(hash) {
    if (!HASH_RE.test(String(hash || ""))) throw fail(400, "改动前内容哈希无效");
    return path.join(blobRoot, hash.slice(0, 2), hash);
  }

  function blobExists(hash) {
    const abs = blobPath(hash);
    try {
      checkStorageDirectory(path.dirname(abs), false);
      const stat = fs.lstatSync(abs);
      if (stat.isSymbolicLink() || !stat.isFile()) throw fail(400, "改动前内容块不是普通文件");
      return true;
    } catch (err) {
      if (err.code === "ENOENT") return false;
      throw err;
    }
  }

  function saveBlob(hash, buf) {
    const abs = blobPath(hash);
    checkStorageDirectory(path.dirname(abs), true);
    if (blobExists(hash)) return false;
    atomicWrite(abs, buf);
    return true;
  }

  function readBlob(hash) {
    const abs = blobPath(hash);
    checkStorageDirectory(path.dirname(abs), false);
    const stat = fs.lstatSync(abs);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size > opts.maxHashBytes) throw fail(400, "改动前内容块无效");
    let fd;
    try {
      fd = fs.openSync(abs, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      const opened = fs.fstatSync(fd);
      if (!opened.isFile() || opened.size > opts.maxHashBytes || opened.dev !== stat.dev || opened.ino !== stat.ino) {
        throw fail(400, "改动前内容块在读取时发生变化");
      }
      const buf = fs.readFileSync(fd);
      if (buf.length > opts.maxHashBytes || sha256Buffer(buf) !== hash) throw fail(400, "改动前内容块损坏");
      checkStorageDirectory(path.dirname(abs), false);
      return buf;
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  }

  function cacheDiff(hash, text) {
    if (!hash || typeof text !== "string") return;
    if (diffCache.has(hash)) diffCache.delete(hash);
    diffCache.set(hash, text);
    while (diffCache.size > DIFF_CACHE_MAX) {
      diffCache.delete(diffCache.keys().next().value);
    }
  }

  function storeDiffOnRecord(rec, diffText) {
    if (!rec || typeof rec !== "object") return false;
    if (typeof diffText !== "string" || !diffText) {
      rec.diff = null;
      delete rec.diffBlob;
      delete rec.diffSha256;
      return false;
    }
    const buf = Buffer.from(diffText, "utf8");
    if (buf.length <= DIFF_BLOB_THRESHOLD || buf.length > opts.maxHashBytes) {
      rec.diff = diffText;
      delete rec.diffBlob;
      delete rec.diffSha256;
      return false;
    }
    try {
      const hash = sha256Buffer(buf);
      saveBlob(hash, buf);
      rec.diffSha256 = hash;
      rec.diffBlob = true;
      rec.diff = null;
      cacheDiff(hash, diffText);
      return true;
    } catch (_) {
      rec.diff = diffText;
      delete rec.diffBlob;
      delete rec.diffSha256;
      return false;
    }
  }

  function readDiffForRecord(rec) {
    if (!rec || typeof rec !== "object") return null;
    if (typeof rec.diff === "string" && rec.diff) return rec.diff;
    if (!rec.diffBlob || !HASH_RE.test(String(rec.diffSha256 || ""))) return null;
    const hash = rec.diffSha256;
    if (diffCache.has(hash)) {
      const cached = diffCache.get(hash);
      diffCache.delete(hash);
      diffCache.set(hash, cached);
      return cached;
    }
    try {
      const text = readBlob(hash).toString("utf8");
      cacheDiff(hash, text);
      return text;
    } catch (_) {
      return null;
    }
  }

  function resolvePublicArtifact(rec) {
    const out = publicArtifact(rec);
    if (out && out.diff == null && rec && rec.diffBlob && rec.diffSha256) {
      out.diff = readDiffForRecord(rec);
    }
    return out;
  }

  function externalizeInlineDiffs() {
    let migrated = 0;
    for (const rec of Object.values(store.state.artifacts || {})) {
      if (!rec || typeof rec !== "object") continue;
      if (typeof rec.diff === "string" && Buffer.byteLength(rec.diff, "utf8") > DIFF_BLOB_THRESHOLD) {
        if (storeDiffOnRecord(rec, rec.diff)) migrated += 1;
      }
    }
    return migrated;
  }

  // This service is the sole publisher of new artifact records and baseline
  // pins. Add both to the current sweep synchronously. Never subtract a hash
  // mid-pass, even if a turn is cancelled or a record is removed.
  function protectRecord(rec) {
    if (rec?.beforeBlob && HASH_RE.test(rec.beforeSha256)) gcProtected.add(rec.beforeSha256);
    if (rec?.diffBlob && HASH_RE.test(rec.diffSha256)) gcProtected.add(rec.diffSha256);
  }

  function pinBaseline(pinned, hash) {
    pinned.add(hash);
    gcProtected?.add(hash);
  }

  async function runGarbageCollection() {
    const summary = { deleted: 0, deletedBytes: 0, totalBytes: 0, referenced: 0 };
    const blobs = [];
    for (const pins of pendingBaselines.values()) for (const hash of pins) gcProtected.add(hash);
    let prefixes;
    try {
      checkStorageDirectory(blobRoot, false);
      prefixes = await fs.promises.readdir(blobRoot, { withFileTypes: true });
    } catch (err) {
      if (err.code === "ENOENT") return summary;
      throw err;
    }
    for (const prefix of prefixes) {
      if (closed || relay.closing) return summary;
      if (!/^[a-f0-9]{2}$/.test(prefix.name) || !prefix.isDirectory() || prefix.isSymbolicLink()) continue;
      const dir = path.join(blobRoot, prefix.name);
      checkStorageDirectory(dir, false);
      const entries = await fs.promises.readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (closed || relay.closing) return summary;
        if (!entry.isFile() || entry.isSymbolicLink() || !HASH_RE.test(entry.name) || !entry.name.startsWith(prefix.name)) continue;
        const abs = path.join(dir, entry.name);
        checkStorageDirectory(dir, false);
        const stat = await fs.promises.lstat(abs).catch((err) => { if (err.code !== "ENOENT") throw err; return null; });
        if (!stat || !stat.isFile() || stat.isSymbolicLink()) continue;
        summary.totalBytes += stat.size;
        blobs.push({ hash: entry.name, abs, bytes: stat.size, mtimeMs: stat.mtimeMs,
          ctimeMs: stat.ctimeMs, dev: stat.dev, ino: stat.ino });
      }
    }
    if (!blobs.length || closed || relay.closing) return summary;
    blobs.sort((a, b) => a.mtimeMs - b.mtimeMs);
    const records = store.state.artifacts;
    let work = 0, until = performance.now() + 6;
    const sliceFull = () => ++work > 50 || performance.now() >= until;
    async function nextSlice() {
      await new Promise(resolve => setImmediate(resolve));
      work = 1;
      until = performance.now() + 6;
    }
    for (const id of Object.keys(records)) {
      if (sliceFull()) {
        await nextSlice();
        if (closed || relay.closing || records !== store.state.artifacts) return summary;
      }
      protectRecord(records[id]);
    }
    const timestamp = nowMs();
    let checkOwner = true;
    for (const blob of blobs) {
      if (sliceFull()) {
        await nextSlice();
        checkOwner = true;
      }
      if (closed || relay.closing || records !== store.state.artifacts) break;
      const referenced = gcProtected.has(blob.hash);
      if (referenced) {
        summary.referenced++;
        if (timestamp - blob.mtimeMs < DAY_MS) continue;
      } else if (summary.totalBytes <= opts.maxBlobBytes && timestamp - blob.mtimeMs <= opts.maxBlobAgeMs) continue;
      // No await between validating the writer, directory, file identity and
      // live pin set and performing the mutation. Refuse replacements even at
      // the same content-addressed path.
      if (checkOwner) {
        if (store.assertWritable) store.assertWritable();
        else relay.assertPersistenceWritable?.();
        checkOwner = false;
      }
      checkStorageDirectory(path.dirname(blob.abs), false);
      const before = fs.lstatSync(blob.abs, { throwIfNoEntry: false });
      if (!before?.isFile() || before.isSymbolicLink() || before.dev !== blob.dev || before.ino !== blob.ino ||
          before.size !== blob.bytes || before.mtimeMs !== blob.mtimeMs || before.ctimeMs !== blob.ctimeMs) continue;
      if (referenced) {
        // Refresh the last observed reference at most once per day.
        let fd;
        try {
          fd = fs.openSync(blob.abs, fs.constants.O_RDWR | (fs.constants.O_NOFOLLOW || 0));
          const opened = fs.fstatSync(fd);
          if (opened.isFile() && opened.dev === before.dev && opened.ino === before.ino) {
            fs.futimesSync(fd, new Date(timestamp), new Date(timestamp));
          }
        } catch (err) {
          if (!["ENOENT", "EACCES", "EPERM"].includes(err.code)) throw err;
        } finally {
          if (fd !== undefined) fs.closeSync(fd);
        }
        continue;
      }
      if (gcProtected.has(blob.hash)) continue;
      fs.unlinkSync(blob.abs);
      summary.deleted += 1;
      summary.deletedBytes += before.size;
      summary.totalBytes -= before.size;
    }
    return summary;
  }

  function collectGarbage() {
    if (closed) return Promise.resolve({ deleted: 0, deletedBytes: 0, totalBytes: 0, referenced: 0 });
    if (gcPromise) return gcPromise;
    gcProtected = new Set();
    gcPromise = runGarbageCollection().finally(() => { gcPromise = null; gcProtected = null; });
    return gcPromise;
  }

  async function close() {
    closed = true;
    if (startupTimer !== null) clearTimer(startupTimer);
    if (dailyTimer !== null) clearDaily(dailyTimer);
    startupTimer = null;
    dailyTimer = null;
    // Drain already accepted captures before releasing their pins or the
    // writer. Unsent turns cancel at the next directory entry boundary.
    // Each outstanding operation reports errors to its own caller.
    await Promise.allSettled([scanTail, gcPromise]);
    pendingBaselines.clear();
    statCache.clear();
    diffCache.clear();
  }

  if (opts.externalizeDiffs !== false) {
    try { externalizeInlineDiffs(); } catch (_) {}
  }

  if (opts.timer !== false) {
    const launchGc = () => { collectGarbage().catch(error => {
      relay.emitGlobal?.("scheduler-error", { code: error.code || "ARTIFACT_GC_FAILED" });
    }); };
    startupTimer = setTimer(() => { startupTimer = null; launchGc(); }, 45000);
    dailyTimer = setDaily(launchGc, DAY_MS);
    if (startupTimer && typeof startupTimer.unref === "function") startupTimer.unref();
    if (dailyTimer && typeof dailyTimer.unref === "function") dailyTimer.unref();
  }

  function persist() {
    if (typeof relay.saveNow === "function") relay.saveNow();
    else store.save();
  }

  function persistSoon() {
    if (typeof relay.saveSoon === "function") relay.saveSoon();
    else persist();
  }

  function skipPaths() {
    const extra = [dataDir];
    if (opts.skipAbsPaths) extra.push(...opts.skipAbsPaths);
    return extra;
  }

  function modeOf(session, extra) {
    const fromExtra = extra && extra.executionMode;
    if (fromExtra === "project" || fromExtra === "read-only" || fromExtra === "full") return fromExtra;
    if (session && (session.executionMode === "project" || session.executionMode === "read-only" || session.executionMode === "full")) {
      return session.executionMode;
    }
    const settings = store.state.settings || {};
    if (settings.executionMode === "project" || settings.executionMode === "full") return settings.executionMode;
    return "read-only";
  }

  // Keep the existing scan order even when two sessions use the same project.
  // Waiting for a previous walk does not consume the next walk's time budget.
  function turnSnapshot(project, options, cancelled) {
    if (closed) throw fail(503, "产物服务已关闭");
    const run = async () => {
      const steps = snapshotSteps(project, options, true);
      for (;;) {
        if (cancelled?.()) throw fail(409, "任务已停止，轮前扫描已取消");
        const result = steps.next();
        if (result.done) return result.value;
        options.onWalkYield?.();
        await new Promise(resolve => setImmediate(resolve));
      }
    };
    const pending = scanTail ? scanTail.then(run, run) : run();
    scanTail = pending;
    const clear = () => { if (scanTail === pending) scanTail = null; };
    pending.then(clear, clear);
    return pending;
  }

  async function beforeTurn(session, agentMsg, extra) {
    const mode = modeOf(session, extra);
    if (mode !== "project" && mode !== "full") {
      return { mode, project: session && session.project, baseline: null, error: null };
    }
    const project = session && session.project;
    if (!project || !path.isAbsolute(project)) {
      return { mode, project, baseline: null, error: "项目路径无效，未做基线扫描" };
    }
    const baselineToken = newId("baseline");
    const pinned = new Set();
    const job = relay.getJob?.(session.id);
    pendingBaselines.set(baselineToken, pinned);
    try {
      let writtenBytes = 0;
      // A verified, pinned blob can serve duplicate files in the same slice.
      // Revalidate after every suspension, even if the source stat is cached.
      const verified = new Set();
      function hasBlob(hash) {
        if (verified.has(hash)) return true;
        if (!blobExists(hash)) return false;
        verified.add(hash);
        return true;
      }
      const baseline = await turnSnapshot(project, {
        ...opts, skipAbsPaths: skipPaths(),
        statCache,
        onWalkYield() { verified.clear(); },
        canReuseCached(cached) {
          // A matching project stat cannot prove the stored blob survived GC
          // or that its parent directory is still safe to traverse.
          try { return Boolean(cached && cached.sha256 && hasBlob(cached.sha256)); }
          catch (_) { return false; }
        },
        onCachedFile(rec) {
          pinBaseline(pinned, rec.sha256);
          rec.beforeBlob = true;
        },
        onFile(rec, buf) {
          try {
            const exists = hasBlob(rec.sha256);
            if (!exists && writtenBytes + buf.length > opts.maxBaselineTotal) {
              rec.beforeNote = "单轮基线写入超过 64MB，没有保存改动前内容";
              return;
            }
            pinBaseline(pinned, rec.sha256);
            if (!exists && saveBlob(rec.sha256, buf)) writtenBytes += buf.length;
            verified.add(rec.sha256);
            rec.beforeBlob = true;
          } catch (err) {
            rec.beforeNote = `改动前内容未保存：${err.code || err.message || "err"}`;
          }
        },
      }, () => closed || relay.closing || job?.stopRequested || (job && relay.getJob(session.id) !== job));
      return { mode, project, baseline, baselineToken, error: null };
    } catch (err) {
      pendingBaselines.delete(baselineToken);
      return { mode, project, baseline: null, error: String(err && err.message ? err.message : err) };
    }
  }

  function discardBeforeTurn(session, agentMsg, beforeResult) {
    if (beforeResult && beforeResult.baselineToken) pendingBaselines.delete(beforeResult.baselineToken);
  }

  function writeBytes(id, buf) {
    const abs = path.join(artifactDir(dataDir), id);
    const rel = path.relative(artifactDir(dataDir), abs);
    if (rel.startsWith("..") || path.isAbsolute(rel)) throw fail(500, "产物路径无效");
    checkStorageDirectory(artifactDir(dataDir), false);
    atomicWrite(abs, buf);
    return abs;
  }

  function captureFile({ session, agentMsg, extra, rel, action, beforeRec, afterRec, project, captureRemaining, incompleteBaseline }) {
    const rec = {
      id: newId("art"),
      sessionId: session.id,
      taskId: (extra && extra.taskId) || (agentMsg && agentMsg.taskId) || null,
      messageId: agentMsg && agentMsg.id || null,
      path: path.join(project, rel.split("/").join(path.sep)),
      relPath: rel,
      name: path.basename(rel),
      mime: "text/plain",
      kind: "text",
      bytes: 0,
      sha256: null,
      beforeSha256: action === "added" ? null : ((beforeRec && beforeRec.sha256) || null),
      beforeBlob: action !== "added" && Boolean(beforeRec && beforeRec.beforeBlob),
      afterSha256: action === "deleted" ? null : ((afterRec && afterRec.sha256) || null),
      revertable: false,
      revertNote: "",
      action,
      diff: null,
      truncated: false,
      note: "",
      createdAt: nowIso(),
      hasContent: false,
    };
    function finish() {
      let reason = "";
      if (incompleteBaseline) reason = "扫描被截断或缺少轮前基线";
      else if (rec.truncated) reason = rec.note || "捕获被截断";
      else if ((beforeRec && beforeRec.skipped === "symlink") || (afterRec && afterRec.skipped === "symlink")) reason = "是符号链接";
      else if (action !== "added" && (!rec.beforeSha256 || !rec.beforeBlob)) {
        reason = beforeRec && beforeRec.beforeNote;
        if (!reason) reason = beforeRec && beforeRec.skipped === "too-large"
          ? "文件超过 4MB，没有保存改动前内容" : "没有保存改动前内容";
      } else if (action !== "deleted" && !rec.afterSha256) reason = "没有保存改动后哈希，无法检查冲突";
      const checked = inspectProjectPath(project, rel);
      if (!checked.ok) reason = checked.note;
      rec.revertable = !reason;
      rec.revertNote = reason || "";
      return rec;
    }
    if (action === "deleted") {
      rec.sha256 = beforeRec && beforeRec.sha256 || null;
      rec.bytes = beforeRec && beforeRec.bytes || 0;
      rec.note = "文件已删除，仅保留元数据";
      rec.mime = classify(rec.name, "").mime;
      return finish();
    }
    rec.bytes = afterRec && afterRec.bytes || 0;
    rec.sha256 = afterRec && afterRec.sha256 || null;
    const inside = inspectProjectPath(project, rel);
    if (!inside.ok) {
      rec.truncated = true;
      rec.note = inside.note;
      return finish();
    }
    if (afterRec && afterRec.skipped) {
      rec.truncated = true;
      rec.note = afterRec.skipped === "too-large" ? "文件超过 4MB，仅保留元数据" : "文件无法安全读取，仅保留元数据";
      return finish();
    }
    if (rec.bytes > captureRemaining) {
      rec.truncated = true;
      rec.note = "未复制内容（捕获上限）";
      return finish();
    }
    let buf = null;
    try {
      buf = readProjectBytes(project, rel, opts.maxHashBytes);
    } catch (err) {
      rec.truncated = true;
      rec.note = `无法读取产物：${err.code || err.message || "err"}`;
      rec.sha256 = afterRec && afterRec.sha256 || null;
      rec.bytes = afterRec && afterRec.bytes || 0;
      return finish();
    }
    if (!buf) {
      rec.truncated = true;
      rec.note = "文件不存在，未复制内容";
      return finish();
    }
    rec.bytes = buf.length;
    rec.sha256 = sha256Buffer(buf);
    rec.afterSha256 = rec.sha256;
    const cls = classify(rec.name, "");
    rec.kind = cls.kind === "file" ? (looksText(rec.name, buf) ? "text" : "binary") : cls.kind;
    rec.mime = cls.kind === "file" && rec.kind === "text" ? "text/plain" : cls.mime;
    if (buf.length > opts.maxHashBytes) {
      rec.truncated = true;
      rec.note = "文件超过 4MB，仅保留元数据";
      return finish();
    }
    if (afterRec && afterRec.sha256 !== rec.sha256) {
      rec.truncated = true;
      rec.note = "文件在捕获时发生变化，未保存内容";
      return finish();
    }
    writeBytes(rec.id, buf);
    rec.hasContent = true;
    if (rec.kind === "text") {
      const hasBeforeText = beforeRec && typeof beforeRec.content === "string";
      // A known modified file without captured old text is not an added file.
      // Preserve bytes/hashes, but do not manufacture +N/-0 statistics.
      if (action === "modified" && !hasBeforeText) {
        rec.note = rec.note || "缺少轮前文本，未生成行数差异；已保存当前文件";
      } else {
        const oldText = hasBeforeText ? beforeRec.content : "";
        const generatedDiff = unifiedDiff(rel, oldText, buf.toString("utf8"), opts.maxDiffLines);
        storeDiffOnRecord(rec, generatedDiff);
      }
      if (!rec.diff && !rec.diffBlob && action === "modified") rec.note = rec.note || "差异过大或缺少旧内容，已保存当前文件";
    }
    return finish();
  }

  async function afterTurn(session, agentMsg, extra, beforeResult) {
    const result = {
      artifacts: [],
      error: null,
      truncated: false,
      truncationReason: "",
      note: "",
      baselineStatus: "missing",
    };
    try {
      const mode = (beforeResult && beforeResult.mode) || modeOf(session, extra);
      if (mode !== "project" && mode !== "full") {
        if (agentMsg) agentMsg.artifactCapture = { ids: [], error: null };
        return result;
      }
      const project = (beforeResult && beforeResult.project) || (session && session.project);
      if (!project || !path.isAbsolute(project)) {
        result.error = "项目路径无效，未捕获产物";
        result.note = result.error;
        if (agentMsg) {
          agentMsg.deliveryError = result.error;
          agentMsg.artifactCapture = { ids: [], error: result.error };
        }
        return result;
      }
      const before = beforeResult && beforeResult.baseline;
      const hasBaseline = before && before.files && typeof before.files === "object" && !Array.isArray(before.files);
      const matchingRoot = hasBaseline && typeof before.root === "string" && samePath(before.root, project);
      if (!hasBaseline || !matchingRoot) {
        result.baselineStatus = hasBaseline ? "mismatched" : "missing";
        result.error = beforeResult && beforeResult.error
          ? String(beforeResult.error) : (hasBaseline ? "轮前基线不属于当前项目，无法确定本轮改动" : "缺少轮前基线，无法确定本轮改动");
        result.note = result.error;
        if (agentMsg) {
          agentMsg.artifacts = [];
          agentMsg.deliveryError = result.error;
          agentMsg.artifactCapture = { ids: [], error: result.error, note: result.note,
            basis: "turn-workspace-snapshot", baselineStatus: result.baselineStatus };
        }
        return result;
      }
      const after = await turnSnapshot(project, { ...opts, skipAbsPaths: skipPaths(), statCache });
      const diff = diffSnapshots(before, after);
      result.baselineStatus = before.truncated || after.truncated ? "partial" : "complete";
      result.truncated = Boolean((before && before.truncated) || after.truncated);
      result.truncationReason = (after.truncationReason || (before && before.truncationReason) || "");
      if (result.truncated) {
        result.note = `项目扫描不完整（${result.truncationReason || "truncated"}），产物可能不全；这不是操作系统隔离。`;
      }
      if (beforeResult && beforeResult.error) {
        result.error = beforeResult.error;
        result.note = [result.note, beforeResult.error].filter(Boolean).join(" ");
      }
      const changes = [
        ...diff.added.map((rel) => ({ rel, action: "added" })),
        ...diff.modified.map((rel) => ({ rel, action: "modified" })),
        ...diff.removed.map((rel) => ({ rel, action: "deleted" })),
      ];
      let capturedBytes = 0;
      for (const change of changes) {
        const rec = captureFile({
          session,
          agentMsg,
          extra,
          rel: change.rel,
          action: change.action,
          beforeRec: before.files[change.rel],
          afterRec: after.files[change.rel],
          project,
          captureRemaining: Math.max(0, opts.maxCaptureTotal - capturedBytes),
          incompleteBaseline: !beforeResult || !beforeResult.baseline || Boolean(before.truncated || after.truncated),
        });
        if (rec.truncated) {
          result.truncated = true;
          result.truncationReason = result.truncationReason || "capture-size";
        }
        capturedBytes += rec.hasContent ? rec.bytes : 0;
        store.state.artifacts[rec.id] = rec;
        if (gcProtected) protectRecord(rec);
        result.artifacts.push(resolvePublicArtifact(rec));
      }
      const ids = result.artifacts.map((a) => a.id);
      if (agentMsg) {
        agentMsg.artifacts = ids;
        agentMsg.artifactCapture = {
          ids,
          error: result.error,
          truncated: result.truncated,
          note: result.note,
          basis: "turn-workspace-snapshot",
          baselineStatus: result.baselineStatus,
        };
        if (result.error) agentMsg.deliveryError = result.error;
      }
      persistSoon();
      return result;
    } catch (err) {
      result.error = String(err && err.message ? err.message : err);
      result.note = `产物捕获失败：${result.error}`;
      if (agentMsg) {
        agentMsg.deliveryError = result.error;
        agentMsg.artifactCapture = { ids: [], error: result.error };
      }
      return result;
    } finally {
      if (beforeResult && beforeResult.baselineToken) pendingBaselines.delete(beforeResult.baselineToken);
    }
  }

  function list(sessionId) {
    const all = Object.values(store.state.artifacts || {});
    let items = all;
    if (sessionId) {
      const sess = store.state.sessions && store.state.sessions[sessionId];
      const lanes = sess && sess.groupLanes && typeof sess.groupLanes === "object"
        ? new Set([sessionId, ...Object.values(sess.groupLanes).filter(Boolean)])
        : null;
      items = lanes ? all.filter((a) => lanes.has(a.sessionId)) : all.filter((a) => a.sessionId === sessionId);
    }
    items.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
    const truncated = items.some((a) => a.truncated);
    const note = truncated ? "部分产物在扫描或复制时被截断，不能当作完整目录隔离结果。" : "";
    return { artifacts: items.map(resolvePublicArtifact), truncated, note };
  }

  function get(id) {
    const rec = store.state.artifacts[id];
    if (!rec) throw fail(404, "产物不存在");
    return resolvePublicArtifact(rec);
  }

  function readContent(id) {
    const rec = store.state.artifacts[id];
    if (!rec) throw fail(404, "产物不存在");
    if (rec.action === "deleted" || !rec.hasContent) {
      throw fail(404, rec.action === "deleted" ? "文件已删除，仅保留元数据" : (rec.note || "产物没有保存文件内容"));
    }
    const abs = path.join(artifactDir(dataDir), rec.id);
    const rel = path.relative(artifactDir(dataDir), abs);
    if (rel.startsWith("..") || path.isAbsolute(rel)) throw fail(404, "产物不存在");
    if (!fs.existsSync(abs)) throw fail(404, "产物文件缺失");
    return { rec: resolvePublicArtifact(rec), buf: fs.readFileSync(abs), raw: rec };
  }

  function addProjectReference(sessionId, filePath) {
    const session = relay.getSession(sessionId);
    const project = session.project;
    if (!project || !path.isAbsolute(project)) throw fail(400, "会话没有有效的项目路径");
    const requested = String(filePath || "").trim();
    if (!requested) throw fail(400, "请提供要引用的文件路径");
    const abs = path.isAbsolute(requested) ? requested : path.join(project, requested);
    const inside = assertInsideAuthorized(project, abs);
    if (!inside.ok) throw fail(400, "路径必须在当前项目内");
    const realPath = inside.realPath || abs;
    const name = path.basename(realPath);
    const sourcePath = posixRel(path.relative(project, realPath));
    let buf;
    try {
      buf = readProjectBytes(project, sourcePath, MAX_BUFFER_FILE);
    } catch (err) {
      if (err.statusCode) throw err;
      throw fail(400, `无法读取文件：${err.code || err.message || "err"}`);
    }
    const hash = sha256Buffer(buf);
    const meta = files.add({
      sessionId,
      name,
      mime: classify(name, "").mime,
      data: buf,
      currentIds: (session.draftAttachments || []).map((a) => a.id),
    }, { sourcePath, hash, absoluteSource: realPath });
    const publicMeta = {
      ...meta,
      sourcePath,
      hash,
    };
    session.draftAttachments = [...(session.draftAttachments || []).filter((a) => a.id !== meta.id), publicMeta];
    if (typeof relay.touchSession === "function") relay.touchSession(session);
    else touchSession(session, { now: nowIso() });
    persist();
    return publicMeta;
  }

  const service = {
    beforeTurn,
    discardBeforeTurn,
    afterTurn,
    list,
    get,
    readContent,
    addProjectReference,
    snapshotProject: (root) => snapshotProject(root, { ...opts, skipAbsPaths: skipPaths() }),
    diffSnapshots,
    readBlob,
    blobPath,
    inspectProjectPath,
    readProjectBytes,
    maxHashBytes: opts.maxHashBytes,
    collectGarbage,
    close,
  };
  const { createRevertService } = require("./revert");
  Object.assign(service, createRevertService(relay, service, { ...opts, now: nowMs }));
  return service;
}

module.exports = {
  SKIP_DIRS,
  DEFAULT_LIMITS,
  snapshotProject,
  diffSnapshots,
  unifiedDiff,
  publicArtifact,
  createArtifactService,
  definedOptions,
  inspectProjectPath,
  readProjectBytes,
};
