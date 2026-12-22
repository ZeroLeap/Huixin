"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const STORAGE_CONFIG_VERSION = 1;
const MAX_CONFIG_BYTES = 64 * 1024;
const ALLOWED_CLEANUP_TARGETS = new Set(["cache", "trash", "artifacts_old"]);
const MIN_ARTIFACTS_MAX_AGE_DAYS = 7;
const MAX_ARTIFACTS_MAX_AGE_DAYS = 365;
const DEFAULT_ARTIFACTS_MAX_AGE_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

const CATEGORY_SPECS = [
  { id: "artifacts", label: "改动快照与产物", cleanable: true, hint: "可按时间清理超期旧快照，不影响聊天文字" },
  { id: "files", label: "上传图片与附件", cleanable: false, hint: "对话中附带的图片与文件" },
  { id: "voice", label: "离线语音模型", cleanable: false, hint: "本机离线语音识别模型" },
  { id: "sessions", label: "对话与引擎记录", cleanable: false, hint: "包含 sessions、pi-sessions、state.json 与主动记忆" },
  { id: "cache", label: "临时缓存", cleanable: true, hint: "可安全清理，需要时自动重建" },
  { id: "trash", label: "已删除会话回收站", cleanable: true, hint: "已删除会话的历史残留" },
  { id: "other", label: "其他配置与凭据", cleanable: false, hint: "凭据保险箱、工作区与导入索引" },
];

const SKIP_COPY_NAMES = new Set([
  ".mh-state-owner.lock",
  "runtime-server.json",
  "standalone-instance.json",
]);

function makeError(statusCode, code, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  return err;
}

function defaultAppDataDirectory(platform = process.platform, home = os.homedir(), env = process.env) {
  if (platform === "darwin") return path.posix.join(home, "Library/Application Support");
  return (env && env.LOCALAPPDATA) || path.join(home, "AppData", "Local");
}

function storageConfigPath(localAppData = defaultAppDataDirectory()) {
  return path.join(localAppData, "Huixin", "storage-config.json");
}

function defaultStandaloneDataRoot(localAppData = defaultAppDataDirectory()) {
  return path.join(localAppData, "Huixin", "standalone");
}

function isCaseInsensitivePlatform(platform = process.platform) {
  return platform === "win32" || platform === "darwin";
}

function canonicalKey(p, platform = process.platform) {
  const resolved = path.resolve(p);
  if (platform === "darwin") return resolved.normalize("NFC").toLowerCase();
  if (platform === "win32") return resolved.toLowerCase();
  return resolved;
}

function isSameOrInside(parent, child, platform = process.platform) {
  const rel = path.relative(canonicalKey(parent, platform), canonicalKey(child, platform));
  return rel === "" || (!rel.startsWith(".." + path.sep) && rel !== ".." && !path.isAbsolute(rel));
}

function isFilesystemRoot(resolvedPath) {
  const parsed = path.parse(resolvedPath);
  const normRoot = parsed.root.replace(/[\\/]+$/, "");
  const normPath = resolvedPath.replace(/[\\/]+$/, "");
  return normPath.toLowerCase() === normRoot.toLowerCase();
}

function parsePendingSync(raw, targetRoot) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  if (typeof raw.fromDataRoot !== "string") return null;
  const trimmed = raw.fromDataRoot.trim();
  if (!trimmed || /[\x00-\x1f]/.test(trimmed) || !path.isAbsolute(trimmed)) return null;
  const resolved = path.resolve(trimmed);
  if (isFilesystemRoot(resolved)) return null;
  if (targetRoot && canonicalKey(resolved) === canonicalKey(targetRoot)) return null;
  const migratedAt = typeof raw.migratedAt === "string" && Number.isFinite(Date.parse(raw.migratedAt))
    ? raw.migratedAt
    : null;
  if (!migratedAt) return null;
  return { fromDataRoot: resolved, migratedAt };
}

function readStorageConfig(configPath = storageConfigPath()) {
  if (typeof configPath !== "string" || !configPath || !path.isAbsolute(configPath)) return null;
  try {
    const parentInfo = fs.lstatSync(path.dirname(configPath), { throwIfNoEntry: false });
    if (!parentInfo || parentInfo.isSymbolicLink() || !parentInfo.isDirectory()) return null;
    const fileInfo = fs.lstatSync(configPath, { throwIfNoEntry: false });
    if (!fileInfo || fileInfo.isSymbolicLink() || !fileInfo.isFile() || fileInfo.size > MAX_CONFIG_BYTES) return null;
    const parsed = JSON.parse(fs.readFileSync(configPath, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    if (parsed.version !== STORAGE_CONFIG_VERSION || typeof parsed.dataRoot !== "string") return null;
    const trimmed = parsed.dataRoot.trim();
    if (!trimmed || /[\x00-\x1f]/.test(trimmed) || !path.isAbsolute(trimmed)) return null;
    const resolved = path.resolve(trimmed);
    if (isFilesystemRoot(resolved)) return null;
    const pendingSync = parsePendingSync(parsed.pendingSync, resolved);
    return {
      version: STORAGE_CONFIG_VERSION,
      dataRoot: resolved,
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : null,
      ...(pendingSync ? { pendingSync } : {}),
    };
  } catch (_) {
    return null;
  }
}

function writeStorageConfigAtomic(configPath, dataRoot, now = () => Date.now(), extra = null) {
  if (typeof configPath !== "string" || !path.isAbsolute(configPath)) {
    throw makeError(400, "INVALID_CONFIG_PATH", "存储配置文件路径无效");
  }
  const dir = path.dirname(configPath);
  const existingDir = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (existingDir && (existingDir.isSymbolicLink() || !existingDir.isDirectory())) {
    throw makeError(400, "UNSAFE_CONFIG_DIR", "存储配置目录不可为符号链接或普通文件");
  }
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const existingFile = fs.lstatSync(configPath, { throwIfNoEntry: false });
  if (existingFile && (existingFile.isSymbolicLink() || !existingFile.isFile())) {
    throw makeError(400, "UNSAFE_CONFIG_FILE", "存储配置文件不可为符号链接或目录");
  }
  const resolvedTarget = path.resolve(dataRoot);
  const pendingSync = extra && extra.pendingSync ? parsePendingSync(extra.pendingSync, resolvedTarget) : null;
  const payload = {
    version: STORAGE_CONFIG_VERSION,
    dataRoot: resolvedTarget,
    updatedAt: new Date(now()).toISOString(),
    ...(pendingSync ? { pendingSync } : {}),
  };
  const tmpPath = `${configPath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  try {
    fs.renameSync(tmpPath, configPath);
  } catch (err) {
    try { fs.unlinkSync(tmpPath); } catch (_) {}
    throw err;
  }
  return payload;
}

function findExistingAncestorAndCheckLinks(resolved) {
  const leafStat = fs.lstatSync(resolved, { throwIfNoEntry: false });
  if (leafStat) {
    if (leafStat.isSymbolicLink()) {
      throw makeError(400, "TARGET_SYMLINK_FORBIDDEN", "目标目录不能是符号链接或目录联接");
    }
    if (!leafStat.isDirectory()) {
      throw makeError(400, "TARGET_NOT_DIRECTORY", "目标路径已存在且不是文件夹");
    }
  }
  let cursor = resolved;
  let closestExisting = null;
  while (true) {
    const st = fs.lstatSync(cursor, { throwIfNoEntry: false });
    if (st) {
      if (!closestExisting) closestExisting = cursor;
      if (st.isSymbolicLink()) {
        throw makeError(400, "TARGET_ANCESTOR_SYMLINK", "目标路径或其父目录包含符号链接，出于安全考虑已拒绝");
      }
      if (!st.isDirectory()) {
        throw makeError(400, "TARGET_ANCESTOR_NOT_DIRECTORY", "目标路径的上级位置不是有效目录");
      }
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  if (!closestExisting) {
    throw makeError(400, "TARGET_DRIVE_UNAVAILABLE", "目标磁盘或根路径不可访问");
  }
  const realAncestor = fs.realpathSync.native(closestExisting);
  const canonical = path.resolve(realAncestor, path.relative(closestExisting, resolved));
  return { closestExisting, canonical };
}

function validateTargetDataRoot(target, { appRoot, currentDataRoot, currentDataDir } = {}) {
  if (typeof target !== "string") {
    throw makeError(400, "INVALID_TARGET_PATH", "请提供有效的绝对目录路径");
  }
  const trimmed = target.trim();
  if (!trimmed || trimmed.length > 260 || /[\x00-\x1f]/.test(trimmed)) {
    throw makeError(400, "INVALID_TARGET_PATH", "目标目录路径无效或包含非法字符");
  }
  if (!path.isAbsolute(trimmed)) {
    throw makeError(400, "ABSOLUTE_PATH_REQUIRED", "目标数据目录必须是绝对路径（例如 H:\\HuixinData）");
  }
  if (process.platform === "win32" && (/^\\\\[?.]\\/.test(trimmed) || /^\\\\[^\\]/.test(trimmed))) {
    throw makeError(400, "LOCAL_DRIVE_REQUIRED", "请选择本机磁盘目录，不支持网络共享或设备路径");
  }
  const resolved = path.resolve(trimmed);
  if (isFilesystemRoot(resolved)) {
    throw makeError(400, "FILESYSTEM_ROOT_FORBIDDEN", "不能直接选择磁盘根目录，请指定子文件夹（例如 H:\\HuixinData）");
  }

  const { closestExisting, canonical } = findExistingAncestorAndCheckLinks(resolved);

  const checkDisjoint = (refPath, code, message, checkReverse = true) => {
    if (!refPath) return;
    let refReal = path.resolve(refPath);
    try { refReal = fs.realpathSync.native(refReal); } catch (_) {}
    if (isSameOrInside(refReal, canonical) || isSameOrInside(refReal, resolved)) {
      throw makeError(400, code, message);
    }
    if (checkReverse && (isSameOrInside(canonical, refReal) || isSameOrInside(resolved, refReal))) {
      throw makeError(400, code, message);
    }
  };

  if (appRoot) {
    const resolvedApp = path.resolve(appRoot);
    checkDisjoint(resolvedApp, "TARGET_INSIDE_APP", "数据目录不能位于程序安装目录内部或包含程序目录");
    // In packaged builds appRoot is <pkg>/resources/app or <bundle>/Contents/Resources/app.
    const base = path.basename(resolvedApp).toLowerCase();
    const parentBase = path.basename(path.dirname(resolvedApp)).toLowerCase();
    if (base === "app" && parentBase === "resources") {
      const pkgParent = path.resolve(resolvedApp, "../..");
      const pkgRoot = path.basename(pkgParent).toLowerCase() === "contents" && /\.app$/i.test(path.dirname(pkgParent))
        ? path.dirname(pkgParent)
        : pkgParent;
      checkDisjoint(pkgRoot, "TARGET_INSIDE_APP", "数据目录不能位于程序安装目录内部或包含程序目录");
    }
  }

  if (currentDataRoot) {
    checkDisjoint(currentDataRoot, "TARGET_OVERLAPS_CURRENT", "目标目录不能与当前数据目录相同或相互嵌套");
  }
  if (currentDataDir) {
    checkDisjoint(currentDataDir, "TARGET_OVERLAPS_CURRENT", "目标目录不能与当前数据目录相同或相互嵌套");
  }

  return { valid: true, normalized: resolved, canonical, closestExisting };
}

async function getFreeBytes(targetPath) {
  if (typeof fs.promises.statfs !== "function") return null;
  let probe = path.resolve(targetPath);
  while (true) {
    try {
      const st = await fs.promises.statfs(probe);
      const bsize = Number(st?.bsize || 0);
      const avail = Number(st?.bavail ?? st?.bfree ?? 0);
      if (Number.isFinite(bsize) && Number.isFinite(avail) && bsize > 0 && avail >= 0) {
        return bsize * avail;
      }
      return null;
    } catch (err) {
      if (err && (err.code === "ENOENT" || err.code === "ENOTDIR")) {
        const parent = path.dirname(probe);
        if (parent === probe) return null;
        probe = parent;
        continue;
      }
      return null;
    }
  }
}

async function measureEntry(fullPath) {
  let st;
  try {
    st = await fs.promises.lstat(fullPath);
  } catch (_) {
    return { bytes: 0, fileCount: 0 };
  }
  if (st.isSymbolicLink()) return { bytes: 0, fileCount: 0 };
  if (st.isFile()) return { bytes: Number(st.size || 0), fileCount: 1 };
  if (!st.isDirectory()) return { bytes: 0, fileCount: 0 };

  let bytes = 0;
  let fileCount = 0;
  const stack = [fullPath];
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch (_) {
      continue;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const child = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(child);
      } else if (entry.isFile()) {
        try {
          const cst = await fs.promises.lstat(child);
          if (!cst.isSymbolicLink() && cst.isFile()) {
            bytes += Number(cst.size || 0);
            fileCount += 1;
          }
        } catch (_) {}
      }
    }
  }
  return { bytes, fileCount };
}

function classifyTopLevelEntry(name) {
  const lower = String(name || "").toLowerCase();
  if (lower === "artifacts") return "artifacts";
  if (lower === "files" || lower === "attachments.json") return "files";
  if (lower === "voice") return "voice";
  if (
    lower === "sessions"
    || lower === "pi-sessions"
    || lower === "state.json"
    || lower === "state.json.last-good"
    || lower === "agent-memory.json"
  ) {
    return "sessions";
  }
  if (lower === "cache" || lower.startsWith("state.json.tmp-")) return "cache";
  if (lower === "session-trash") return "trash";
  return "other";
}

async function inspectStorageUsage({
  dataDir,
  dataRoot,
  configPath = storageConfigPath(),
  defaultDataRoot = defaultStandaloneDataRoot(),
} = {}) {
  const resolvedDir = path.resolve(dataDir);
  const resolvedRoot = path.resolve(
    dataRoot || (path.basename(resolvedDir).toLowerCase() === "data" ? path.dirname(resolvedDir) : resolvedDir)
  );
  const resolvedDefault = path.resolve(defaultDataRoot);
  const cfg = readStorageConfig(configPath);
  const customDataRoot = cfg ? cfg.dataRoot : null;

  const totals = new Map(CATEGORY_SPECS.map((spec) => [spec.id, { bytes: 0, fileCount: 0 }]));
  let canRelocate = false;

  try {
    const dirStat = await fs.promises.lstat(resolvedDir);
    if (dirStat.isDirectory() && !dirStat.isSymbolicLink()) {
      canRelocate = true;
      const entries = await fs.promises.readdir(resolvedDir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        const catId = classifyTopLevelEntry(entry.name);
        const stats = await measureEntry(path.join(resolvedDir, entry.name));
        const bucket = totals.get(catId);
        bucket.bytes += stats.bytes;
        bucket.fileCount += stats.fileCount;
      }
    }
  } catch (_) {}

  const categories = CATEGORY_SPECS.map((spec) => {
    const bucket = totals.get(spec.id);
    return {
      id: spec.id,
      label: spec.label,
      bytes: bucket.bytes,
      fileCount: bucket.fileCount,
      cleanable: spec.cleanable,
      hint: spec.hint,
    };
  });
  const totalBytes = categories.reduce((sum, item) => sum + item.bytes, 0);
  const freeBytes = await getFreeBytes(resolvedDir);
  const isCustom = canonicalKey(resolvedRoot) !== canonicalKey(resolvedDefault);
  const pendingRelocation = Boolean(customDataRoot && canonicalKey(customDataRoot) !== canonicalKey(resolvedRoot));

  return {
    ok: true,
    currentDataDir: resolvedDir,
    currentDataRoot: resolvedRoot,
    customDataRoot,
    defaultDataRoot: resolvedDefault,
    isCustom,
    pendingRelocation,
    ...(cfg && cfg.pendingSync ? { pendingSync: cfg.pendingSync } : {}),
    canRelocate,
    totalBytes,
    freeBytes,
    categories,
  };
}

async function removeDirectoryContentsSafe(rootDir, { recreate = false } = {}) {
  let freedBytes = 0;
  let removedFiles = 0;
  let rootStat;
  try {
    rootStat = await fs.promises.lstat(rootDir);
  } catch (err) {
    if (err && err.code === "ENOENT") return { freedBytes: 0, removedFiles: 0 };
    throw err;
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return { freedBytes: 0, removedFiles: 0 };

  async function pruneDir(dir, removeSelf) {
    let entries;
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch (_) {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await pruneDir(full, true);
      } else if (entry.isFile()) {
        try {
          const st = await fs.promises.lstat(full);
          if (!st.isSymbolicLink() && st.isFile()) {
            await fs.promises.unlink(full);
            freedBytes += Number(st.size || 0);
            removedFiles += 1;
          }
        } catch (_) {}
      }
    }
    if (removeSelf) {
      try { await fs.promises.rmdir(dir); } catch (_) {}
    }
  }

  await pruneDir(rootDir, false);
  if (recreate) {
    await fs.promises.mkdir(rootDir, { recursive: true });
  }
  return { freedBytes, removedFiles };
}

async function pruneOldArtifactsSafe(artifactsDir, cutoffMs) {
  let freedBytes = 0;
  let removedFiles = 0;
  let rootStat;
  try {
    rootStat = await fs.promises.lstat(artifactsDir);
  } catch (err) {
    if (err && err.code === "ENOENT") return { freedBytes: 0, removedFiles: 0 };
    throw err;
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return { freedBytes: 0, removedFiles: 0 };

  async function walk(dir, isRoot) {
    let entries;
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch (_) {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full, false);
      } else if (entry.isFile()) {
        try {
          const st = await fs.promises.lstat(full);
          if (!st.isSymbolicLink() && st.isFile() && st.mtimeMs < cutoffMs) {
            await fs.promises.unlink(full);
            freedBytes += Number(st.size || 0);
            removedFiles += 1;
          }
        } catch (_) {}
      }
    }
    if (!isRoot) {
      try {
        const remaining = await fs.promises.readdir(dir);
        if (remaining.length === 0) await fs.promises.rmdir(dir);
      } catch (_) {}
    }
  }

  await walk(artifactsDir, true);
  return { freedBytes, removedFiles };
}

async function cleanupStorage({
  dataDir,
  dataRoot,
  configPath = storageConfigPath(),
  defaultDataRoot = defaultStandaloneDataRoot(),
  targets,
  artifactsMaxAgeDays = DEFAULT_ARTIFACTS_MAX_AGE_DAYS,
  now = () => Date.now(),
} = {}) {
  if (!Array.isArray(targets) || targets.length === 0) {
    throw makeError(400, "INVALID_CLEANUP_TARGETS", "请至少选择一项可清理的目标");
  }
  const uniqueTargets = [];
  for (const item of targets) {
    if (typeof item !== "string" || !ALLOWED_CLEANUP_TARGETS.has(item)) {
      throw makeError(400, "INVALID_CLEANUP_TARGETS", "包含不支持的清理目标，仅支持 cache、trash 与 artifacts_old");
    }
    if (!uniqueTargets.includes(item)) uniqueTargets.push(item);
  }
  const rawDays = artifactsMaxAgeDays === undefined ? DEFAULT_ARTIFACTS_MAX_AGE_DAYS : Number(artifactsMaxAgeDays);
  if (!Number.isFinite(rawDays)) {
    throw makeError(400, "INVALID_MAX_AGE_DAYS", "快照保留天数必须是有效数字");
  }
  const clampedDays = Math.min(MAX_ARTIFACTS_MAX_AGE_DAYS, Math.max(MIN_ARTIFACTS_MAX_AGE_DAYS, Math.round(rawDays)));

  const resolvedDir = path.resolve(dataDir);
  let freedBytes = 0;
  let removedFiles = 0;

  for (const target of uniqueTargets) {
    if (target === "cache") {
      const res = await removeDirectoryContentsSafe(path.join(resolvedDir, "cache"), { recreate: true });
      freedBytes += res.freedBytes;
      removedFiles += res.removedFiles;
    } else if (target === "trash") {
      const res = await removeDirectoryContentsSafe(path.join(resolvedDir, "session-trash"), { recreate: false });
      freedBytes += res.freedBytes;
      removedFiles += res.removedFiles;
    } else if (target === "artifacts_old") {
      const cutoffMs = now() - clampedDays * DAY_MS;
      const res = await pruneOldArtifactsSafe(path.join(resolvedDir, "artifacts"), cutoffMs);
      freedBytes += res.freedBytes;
      removedFiles += res.removedFiles;
    }
  }

  const info = await inspectStorageUsage({ dataDir: resolvedDir, dataRoot, configPath, defaultDataRoot });
  return { ok: true, freedBytes, removedFiles, info };
}

function shouldSkipCopyEntry(name) {
  const lower = String(name || "").toLowerCase();
  return SKIP_COPY_NAMES.has(lower) || lower.endsWith(".lock") || lower.startsWith("state.json.tmp-");
}

function replacePathPrefix(str, oldDir, newDir) {
  if (typeof str !== "string" || !str) return { changed: false, value: str };
  const oldNative = path.resolve(oldDir).replace(/[\\/]+$/, "");
  const newNative = path.resolve(newDir).replace(/[\\/]+$/, "");
  const oldPosix = oldNative.replace(/\\/g, "/");
  const newPosix = newNative.replace(/\\/g, "/");
  const ci = isCaseInsensitivePlatform();

  const tryReplace = (candidate, prefix, replacement, sep) => {
    const cmpCand = ci ? candidate.toLowerCase() : candidate;
    const cmpPref = ci ? prefix.toLowerCase() : prefix;
    if (cmpCand === cmpPref) return { changed: true, value: replacement };
    if (cmpCand.startsWith(cmpPref + sep)) {
      return { changed: true, value: replacement + candidate.slice(prefix.length) };
    }
    return null;
  };

  if (oldNative !== oldPosix) {
    const rWin = tryReplace(str, oldNative, newNative, "\\");
    if (rWin) return rWin;
    const rWinMixed = tryReplace(str, oldNative, newNative, "/");
    if (rWinMixed) return rWinMixed;
  }
  const rPosix = tryReplace(str, oldPosix, newPosix, "/");
  if (rPosix) return rPosix;
  return { changed: false, value: str };
}

function rewriteJsonPathsDeep(value, oldDir, newDir, state) {
  if (typeof value === "string") {
    const r = replacePathPrefix(value, oldDir, newDir);
    if (r.changed) state.count += 1;
    return r.value;
  }
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((item) => {
      const prev = state.count;
      const mapped = rewriteJsonPathsDeep(item, oldDir, newDir, state);
      if (state.count !== prev) changed = true;
      return mapped;
    });
    return changed ? next : value;
  }
  if (value && typeof value === "object") {
    let changed = false;
    const next = {};
    for (const [k, v] of Object.entries(value)) {
      const prev = state.count;
      const mappedKey = replacePathPrefix(k, oldDir, newDir);
      const outKey = mappedKey.changed ? mappedKey.value : k;
      if (mappedKey.changed) {
        state.count += 1;
        changed = true;
      }
      const mappedVal = rewriteJsonPathsDeep(v, oldDir, newDir, state);
      if (state.count !== prev) changed = true;
      next[outKey] = mappedVal;
    }
    return changed ? next : value;
  }
  return value;
}

async function rewriteJsonFileIfPresent(filePath, oldDir, newDir) {
  let raw;
  try {
    const st = await fs.promises.lstat(filePath);
    if (st.isSymbolicLink() || !st.isFile()) return 0;
    raw = await fs.promises.readFile(filePath, "utf8");
  } catch (err) {
    if (err && err.code === "ENOENT") return 0;
    throw err;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (_) {
    return 0;
  }
  const counter = { count: 0 };
  const updated = rewriteJsonPathsDeep(parsed, oldDir, newDir, counter);
  if (counter.count === 0) return 0;
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  await fs.promises.writeFile(tmp, `${JSON.stringify(updated, null, 2)}\n`, "utf8");
  await fs.promises.rename(tmp, filePath);
  return counter.count;
}

async function copyPersistentTree(srcDir, dstDir) {
  await fs.promises.mkdir(dstDir, { recursive: true, mode: 0o700 });
  let copiedFiles = 0;
  let copiedBytes = 0;

  async function walk(curSrc, curDst, isRoot) {
    const entries = await fs.promises.readdir(curSrc, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (isRoot && shouldSkipCopyEntry(entry.name)) continue;
      if (!isRoot && entry.name.toLowerCase().endsWith(".lock")) continue;
      const s = path.join(curSrc, entry.name);
      const d = path.join(curDst, entry.name);
      if (entry.isDirectory()) {
        await fs.promises.mkdir(d, { recursive: true, mode: 0o700 });
        await walk(s, d, false);
      } else if (entry.isFile()) {
        const st = await fs.promises.lstat(s);
        if (st.isSymbolicLink() || !st.isFile()) continue;
        await fs.promises.copyFile(s, d);
        try { await fs.promises.utimes(d, st.atime, st.mtime); } catch (_) {}
        copiedFiles += 1;
        copiedBytes += Number(st.size || 0);
      }
    }
  }

  await walk(srcDir, dstDir, true);
  return { copiedFiles, copiedBytes };
}

async function validateTargetStateJson(srcDir, targetDataDir) {
  const srcHasState = fs.existsSync(path.join(srcDir, "state.json")) || fs.existsSync(path.join(srcDir, "state.json.last-good"));
  if (!srcHasState) return;
  const statePath = path.join(targetDataDir, "state.json");
  const lastGoodPath = path.join(targetDataDir, "state.json.last-good");

  const tryParse = async (p) => {
    try {
      const parsed = JSON.parse(await fs.promises.readFile(p, "utf8"));
      return Boolean(parsed && typeof parsed === "object" && !Array.isArray(parsed));
    } catch (_) {
      return false;
    }
  };

  if (await tryParse(statePath)) return;
  if (await tryParse(lastGoodPath)) {
    await fs.promises.copyFile(lastGoodPath, statePath);
    if (await tryParse(statePath)) return;
  }
  throw makeError(500, "TARGET_STATE_VALIDATION_FAILED", "迁移后的状态文件校验失败，已保留原目录不变");
}

async function relocateDataRoot({
  currentDataDir,
  currentDataRoot,
  targetDataRoot,
  configPath = storageConfigPath(),
  appRoot,
  isBusy,
  flushBeforeCopy,
  now = () => Date.now(),
  statfsOverride,
} = {}) {
  if (typeof isBusy === "function" && await isBusy()) {
    throw makeError(409, "STORAGE_RELOCATE_BUSY", "当前有任务正在运行，请等待结束后再迁移数据目录");
  }

  const srcDir = path.resolve(currentDataDir);
  const srcRoot = path.resolve(
    currentDataRoot || (path.basename(srcDir).toLowerCase() === "data" ? path.dirname(srcDir) : srcDir)
  );
  const { normalized: validatedTarget, closestExisting } = validateTargetDataRoot(targetDataRoot, {
    appRoot,
    currentDataRoot: srcRoot,
    currentDataDir: srcDir,
  });

  const targetDataDir = path.join(validatedTarget, "data");
  if (fs.existsSync(path.join(targetDataDir, "state.json")) || fs.existsSync(path.join(targetDataDir, "state.json.last-good"))) {
    throw makeError(409, "TARGET_ALREADY_INITIALIZED", "目标目录已包含彗心数据，请选择空白目录避免覆盖已有记录");
  }

  // Flush any pending in-memory/deferred state writes BEFORE snapshotting srcDir
  // so no recent chat messages or drafts are omitted from the migrated copy.
  if (typeof flushBeforeCopy === "function") {
    await flushBeforeCopy();
  }

  const srcStats = await measureEntry(srcDir);
  const freeBytes = typeof statfsOverride === "function"
    ? await statfsOverride(closestExisting)
    : await getFreeBytes(closestExisting);
  const requiredBytes = Math.ceil(srcStats.bytes * 1.15);
  if (freeBytes !== null && freeBytes <= requiredBytes) {
    throw makeError(400, "INSUFFICIENT_DISK_SPACE", "目标磁盘可用空间不足，至少需要原数据 1.15 倍的剩余空间");
  }

  await fs.promises.mkdir(validatedTarget, { recursive: true, mode: 0o700 });
  const { copiedFiles, copiedBytes } = await copyPersistentTree(srcDir, targetDataDir);

  let rewrittenRefs = 0;
  // 1. Rewrite internal paths inside pi-sessions/*.index.json
  const piDir = path.join(targetDataDir, "pi-sessions");
  try {
    const entries = await fs.promises.readdir(piDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isFile() && entry.name.endsWith(".index.json")) {
        rewrittenRefs += await rewriteJsonFileIfPresent(path.join(piDir, entry.name), srcDir, targetDataDir);
      }
    }
  } catch (_) {}

  // 2. Rewrite internal paths inside catalog / imported registry files
  for (const relFile of ["native-catalog-cache.json", "mcp-imported.json", "skills-imported.json"]) {
    rewrittenRefs += await rewriteJsonFileIfPresent(path.join(targetDataDir, relFile), srcDir, targetDataDir);
  }

  // 3. Rewrite default workspace references inside target state.json (and .last-good)
  const srcWorkspaceDir = path.join(srcDir, "workspaces");
  const dstWorkspaceDir = path.join(targetDataDir, "workspaces");
  for (const stateFile of ["state.json", "state.json.last-good"]) {
    rewrittenRefs += await rewriteJsonFileIfPresent(path.join(targetDataDir, stateFile), srcWorkspaceDir, dstWorkspaceDir);
  }

  // 4. Verify target state.json parses cleanly before committing storage-config.json
  await validateTargetStateJson(srcDir, targetDataDir);

  // 5. Atomically update storage-config.json with pendingSync metadata so if the
  // user continues chatting in the old process before restarting (or after an
  // abrupt power-off/shutdown), the next boot automatically catches up newer files
  // from srcRoot before opening targetDataRoot — preventing split-brain data loss.
  const migratedAt = new Date(now()).toISOString();
  writeStorageConfigAtomic(configPath, validatedTarget, now, {
    pendingSync: { fromDataRoot: srcRoot, migratedAt },
  });

  return {
    ok: true,
    targetDataRoot: validatedTarget,
    targetDataDir,
    copiedFiles,
    copiedBytes,
    rewrittenRefs,
    requiresRestart: true,
    oldDataRoot: srcRoot,
  };
}

function rewriteJsonFileSyncIfPresent(filePath, oldDir, newDir) {
  let raw;
  try {
    const st = fs.lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile()) return 0;
    raw = fs.readFileSync(filePath, "utf8");
  } catch (err) {
    if (err && err.code === "ENOENT") return 0;
    throw err;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (_) {
    return 0;
  }
  const counter = { count: 0 };
  const updated = rewriteJsonPathsDeep(parsed, oldDir, newDir, counter);
  if (counter.count === 0) return 0;
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(updated, null, 2)}\n`, "utf8");
  try {
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch (_) {}
    throw err;
  }
  return counter.count;
}

function copyFileAtomicSync(srcPath, dstPath, srcStat) {
  fs.mkdirSync(path.dirname(dstPath), { recursive: true, mode: 0o700 });
  const tmp = `${dstPath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.copyFileSync(srcPath, tmp);
  try {
    fs.renameSync(tmp, dstPath);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch (_) {}
    throw err;
  }
  if (srcStat) {
    try { fs.utimesSync(dstPath, srcStat.atime, srcStat.mtime); } catch (_) {}
  }
}

function parseStateObjectSync(filePath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return Boolean(parsed && typeof parsed === "object" && !Array.isArray(parsed));
  } catch (_) {
    return false;
  }
}

// Runs synchronously at startup BEFORE launching the standalone host for targetDataRoot.
// If the user kept chatting in the old process after relocating (and later rebooted or
// shut down abruptly), catch up every newer persistent file from fromDataRoot -> targetDataRoot
// once, validate state.json, then clear pendingSync so normal boots remain zero-overhead.
function syncPendingRelocation({
  configPath = storageConfigPath(),
  targetDataRoot,
  now = () => Date.now(),
} = {}) {
  const cfg = readStorageConfig(configPath);
  if (!cfg || !cfg.pendingSync) return { synced: false, reason: "no_pending_sync" };
  const resolvedTarget = path.resolve(targetDataRoot || cfg.dataRoot);
  if (canonicalKey(cfg.dataRoot) !== canonicalKey(resolvedTarget)) {
    return { synced: false, reason: "target_mismatch" };
  }
  const { fromDataRoot, migratedAt } = cfg.pendingSync;
  const migratedMs = Date.parse(migratedAt);
  if (!Number.isFinite(migratedMs) || isSameOrInside(fromDataRoot, resolvedTarget) || isSameOrInside(resolvedTarget, fromDataRoot)) {
    writeStorageConfigAtomic(configPath, resolvedTarget, now);
    return { synced: false, cleared: true, reason: "invalid_source" };
  }
  const srcDir = path.join(fromDataRoot, "data");
  const dstDir = path.join(resolvedTarget, "data");
  const srcDirInfo = fs.lstatSync(srcDir, { throwIfNoEntry: false });
  const dstDirInfo = fs.lstatSync(dstDir, { throwIfNoEntry: false });
  if (!srcDirInfo || srcDirInfo.isSymbolicLink() || !srcDirInfo.isDirectory()
    || !dstDirInfo || dstDirInfo.isSymbolicLink() || !dstDirInfo.isDirectory()) {
    writeStorageConfigAtomic(configPath, resolvedTarget, now);
    return { synced: false, cleared: true, reason: "dir_unavailable" };
  }

  // If the new target has already been booted independently (instance file exists or
  // target state.json was written well after migratedAt while older than nothing), never overwrite it.
  const targetInstance = fs.lstatSync(path.join(resolvedTarget, "standalone-instance.json"), { throwIfNoEntry: false });
  const srcStateInfo = fs.lstatSync(path.join(srcDir, "state.json"), { throwIfNoEntry: false });
  const dstStateInfo = fs.lstatSync(path.join(dstDir, "state.json"), { throwIfNoEntry: false });
  if (targetInstance && dstStateInfo && (!srcStateInfo || dstStateInfo.mtimeMs >= srcStateInfo.mtimeMs)) {
    writeStorageConfigAtomic(configPath, resolvedTarget, now);
    return { synced: false, cleared: true, reason: "target_already_active" };
  }

  const copiedRelPaths = [];
  const walkSync = (curSrc, curDst, relBase, isRoot) => {
    const entries = fs.readdirSync(curSrc, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (isRoot && shouldSkipCopyEntry(entry.name)) continue;
      if (!isRoot && entry.name.toLowerCase().endsWith(".lock")) continue;
      const s = path.join(curSrc, entry.name);
      const d = path.join(curDst, entry.name);
      const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walkSync(s, d, rel, false);
        continue;
      }
      if (!entry.isFile()) continue;
      const sStat = fs.lstatSync(s);
      if (sStat.isSymbolicLink() || !sStat.isFile()) continue;
      const dStat = fs.lstatSync(d, { throwIfNoEntry: false });
      if (dStat && (dStat.isSymbolicLink() || !dStat.isFile())) continue;
      const isNewer = !dStat || sStat.mtimeMs > dStat.mtimeMs + 10 || (sStat.mtimeMs > migratedMs && sStat.size !== dStat.size);
      if (!isNewer) continue;
      // Validate state.json before replacing the target copy.
      if (isRoot && (entry.name === "state.json" || entry.name === "state.json.last-good")) {
        if (!parseStateObjectSync(s)) continue;
      }
      copyFileAtomicSync(s, d, sStat);
      copiedRelPaths.push(rel);
    }
  };

  walkSync(srcDir, dstDir, "", true);

  let rewrittenRefs = 0;
  if (copiedRelPaths.length > 0) {
    const piDir = path.join(dstDir, "pi-sessions");
    try {
      for (const entry of fs.readdirSync(piDir, { withFileTypes: true })) {
        if (entry.isFile() && entry.name.endsWith(".index.json")) {
          rewrittenRefs += rewriteJsonFileSyncIfPresent(path.join(piDir, entry.name), srcDir, dstDir);
        }
      }
    } catch (_) {}
    for (const relFile of ["native-catalog-cache.json", "mcp-imported.json", "skills-imported.json"]) {
      if (copiedRelPaths.includes(relFile)) {
        rewrittenRefs += rewriteJsonFileSyncIfPresent(path.join(dstDir, relFile), srcDir, dstDir);
      }
    }
    const srcWorkspaceDir = path.join(srcDir, "workspaces");
    const dstWorkspaceDir = path.join(dstDir, "workspaces");
    for (const stateFile of ["state.json", "state.json.last-good"]) {
      if (copiedRelPaths.includes(stateFile)) {
        rewrittenRefs += rewriteJsonFileSyncIfPresent(path.join(dstDir, stateFile), srcWorkspaceDir, dstWorkspaceDir);
      }
    }
    // Ensure target state.json remains valid; fall back to .last-good if needed.
    const targetState = path.join(dstDir, "state.json");
    const targetLastGood = path.join(dstDir, "state.json.last-good");
    if (!parseStateObjectSync(targetState) && parseStateObjectSync(targetLastGood)) {
      copyFileAtomicSync(targetLastGood, targetState, fs.lstatSync(targetLastGood));
    }
  }

  writeStorageConfigAtomic(configPath, resolvedTarget, now);
  return {
    synced: copiedRelPaths.length > 0,
    cleared: true,
    copiedFiles: copiedRelPaths.length,
    rewrittenRefs,
    fromDataRoot,
  };
}

module.exports = {
  STORAGE_CONFIG_VERSION,
  ALLOWED_CLEANUP_TARGETS,
  CATEGORY_SPECS,
  defaultAppDataDirectory,
  storageConfigPath,
  defaultStandaloneDataRoot,
  readStorageConfig,
  writeStorageConfigAtomic,
  validateTargetDataRoot,
  inspectStorageUsage,
  cleanupStorage,
  relocateDataRoot,
  syncPendingRelocation,
};
