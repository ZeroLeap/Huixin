"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("node:crypto");
const { TextDecoder } = require("node:util");
const { SKIP_DIRS } = require("./artifacts");
const { assertInsideAuthorized } = require("../../probes/lib/paths");

const DEFAULT_LIMITS = {
  maxFiles: 2000,
  maxDepth: 16,
  maxWalkMs: 2000,
};

function posixRel(rel) {
  return String(rel || "").replace(/\\/g, "/");
}

function fail(status, message) {
  const err = new Error(message);
  err.statusCode = status;
  return err;
}

function parseGitignore(text) {
  const rules = [];
  const unsupported = [];
  const lines = String(text || "").split(/\r?\n/);
  for (const rawLine of lines) {
    let line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const negated = line.startsWith("!");
    if (negated) line = line.slice(1);
    if (!line) continue;
    if (/[^\\]\[[^\]]*\]/.test(line) || line.includes("?") && !line.includes("*")) {
      unsupported.push(line);
    }
    const dirOnly = line.endsWith("/");
    if (dirOnly) line = line.slice(0, -1);
    const anchored = line.startsWith("/");
    if (anchored) line = line.slice(1);
    rules.push({
      negated,
      dirOnly,
      anchored,
      pattern: line,
    });
  }
  return { rules, unsupported };
}

function globMatch(segment, glob) {
  if (glob === "**") return true;
  let i = 0;
  let j = 0;
  let star = -1;
  let starIdx = -1;
  while (i < segment.length) {
    if (j < glob.length && (glob[j] === "?" || glob[j] === segment[i])) {
      i += 1;
      j += 1;
      continue;
    }
    if (j < glob.length && glob[j] === "*") {
      star = j;
      starIdx = i;
      j += 1;
      continue;
    }
    if (star !== -1) {
      j = star + 1;
      starIdx += 1;
      i = starIdx;
      continue;
    }
    return false;
  }
  while (j < glob.length && glob[j] === "*") j += 1;
  return j === glob.length;
}

function matchSegments(parts, globs, gi, pi) {
  if (gi === globs.length) return pi === parts.length;
  if (globs[gi] === "**") {
    if (gi === globs.length - 1) return pi < parts.length;
    if (matchSegments(parts, globs, gi + 1, pi)) return true;
    if (pi < parts.length && matchSegments(parts, globs, gi, pi + 1)) return true;
    return false;
  }
  if (pi >= parts.length) return false;
  if (!globMatch(parts[pi], globs[gi])) return false;
  return matchSegments(parts, globs, gi + 1, pi + 1);
}

function ruleMatches(relPath, isDir, rule) {
  const parts = posixRel(relPath).split("/").filter(Boolean);
  const globs = rule.pattern.split("/").filter((p) => p.length);
  if (!globs.length) return false;
  if (rule.dirOnly && !isDir) {
    // directory rule also ignores children via parent check
    return false;
  }
  if (rule.anchored || rule.pattern.includes("/")) {
    return matchSegments(parts, globs, 0, 0);
  }
  const last = globs[globs.length - 1];
  if (globs.length === 1) {
    return parts.some((seg, idx) => {
      if (!globMatch(seg, last)) return false;
      if (rule.dirOnly) return idx < parts.length - 1 || isDir;
      return true;
    });
  }
  for (let start = 0; start <= parts.length - globs.length; start += 1) {
    if (matchSegments(parts, globs, 0, start)) return true;
  }
  return false;
}

function isIgnored(relPath, isDir, rules) {
  if (!relPath) return false;
  const parts = posixRel(relPath).split("/").filter(Boolean);
  let ignored = false;
  const prefixes = [];
  for (let i = 0; i < parts.length; i += 1) {
    prefixes.push(parts.slice(0, i + 1).join("/"));
  }
  for (const prefix of prefixes) {
    const prefixIsDir = prefix !== posixRel(relPath) || isDir;
    let current = false;
    for (const rule of rules) {
      if (ruleMatches(prefix, prefixIsDir, rule)) current = !rule.negated;
    }
    if (current) {
      ignored = true;
      break;
    }
  }
  return ignored;
}

function loadRootGitignore(root) {
  const file = path.join(root, ".gitignore");
  if (!fs.existsSync(file)) return { rules: [], unsupported: ["nested .gitignore (only the project root file is read)"] };
  try {
    const parsed = parseGitignore(fs.readFileSync(file, "utf8"));
    parsed.unsupported.push("nested .gitignore (only the project root file is read)");
    parsed.unsupported.push("character classes [abc] and escaped spaces");
    return parsed;
  } catch (_) {
    return { rules: [], unsupported: ["unreadable .gitignore"] };
  }
}

function listProjectFiles(root, options) {
  const opts = { ...DEFAULT_LIMITS, ...(options || {}) };
  const q = String(opts.q || "").trim().toLowerCase();
  const respectGitignore = opts.respectGitignore !== false;
  if (!root || !path.isAbsolute(root)) {
    const err = fail(400, "项目路径必须是绝对路径");
    throw err;
  }
  const resolvedRoot = path.resolve(root);
  const files = [];
  let truncated = false;
  let visited = 0;
  const started = Date.now();
  const git = respectGitignore ? loadRootGitignore(resolvedRoot) : { rules: [], unsupported: [] };
  if (opts.extraIgnore) {
    const extra = parseGitignore(opts.extraIgnore);
    git.rules = git.rules.concat(extra.rules);
    git.unsupported = (git.unsupported || []).concat(extra.unsupported || []);
  }

  function mark() {
    truncated = true;
  }

  function overLimit() {
    if (truncated) return true;
    if (Date.now() - started > opts.maxWalkMs) {
      mark();
      return true;
    }
    if (visited >= opts.maxFiles) {
      mark();
      return true;
    }
    return false;
  }

  function walk(dir, depth, relBase) {
    if (overLimit()) return;
    if (depth > opts.maxDepth) {
      mark();
      return;
    }
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (_) {
      return;
    }
    for (const entry of entries) {
      if (overLimit()) return;
      if (entry.name === "." || entry.name === "..") continue;
      visited += 1;
      if (overLimit()) return;
      const rel = posixRel(relBase ? `${relBase}/${entry.name}` : entry.name);
      const abs = path.join(dir, entry.name);
      const inside = assertInsideAuthorized(resolvedRoot, abs);
      if (!inside.ok) continue;
      let lstat;
      try {
        lstat = fs.lstatSync(abs);
      } catch (_) {
        continue;
      }
      if (lstat.isSymbolicLink()) continue;
      if (lstat.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        if (respectGitignore && isIgnored(rel, true, git.rules)) continue;
        walk(abs, depth + 1, rel);
        continue;
      }
      if (!lstat.isFile()) continue;
      if (respectGitignore && isIgnored(rel, false, git.rules)) continue;
      if (q && !rel.toLowerCase().includes(q) && !entry.name.toLowerCase().includes(q)) continue;
      files.push({
        path: rel,
        name: entry.name,
        size: lstat.size,
      });
      if (files.length >= opts.maxFiles) {
        mark();
        return;
      }
    }
  }

  if (!fs.existsSync(resolvedRoot)) {
    return { files: [], truncated: true };
  }
  walk(resolvedRoot, 0, "");
  files.sort((a, b) => a.path.localeCompare(b.path));
  return { files, truncated };
}

// Explicit, read-only project browsing. These rules do not alter the existing
// attachment picker or artifact walker. Never index or persist file contents.
const TREE_LIMITS = Object.freeze({ pageSize: 200, maxPageSize: 500, maxEntries: 10000, maxWalkMs: 1000, maxTextBytes: 2 * 1024 * 1024, maxImageBytes: 8 * 1024 * 1024 });
const PRIVATE_DIRS = new Set([".git", ".svn", ".hg", ".mh-local-app", ".artifacts", ".codex", ".claude", ".grok", ".kimi", ".ssh", ".aws", ".azure", ".kube", ".gnupg", ".config", ".npm"]);
function privateName(name) {
  const lower = name.toLowerCase();
  return PRIVATE_DIRS.has(lower) || /^\.env(?:\.|$)/i.test(name)
    || /^(?:\.npmrc|\.yarnrc(?:\.yml)?|\.netrc|\.pypirc|auth\.(?:json|toml)|credentials?(?:\.[^.]+)?|secrets?(?:\.[^.]+)?|id_(?:rsa|dsa|ecdsa|ed25519)(?:\..*)?)$/i.test(name)
    || /\.(?:pem|key|p12|pfx|keystore)$/i.test(name);
}
function relativeProjectPath(value, allowRoot = false) {
  if (typeof value !== "string" || value.length > 4096 || /[\\:\x00-\x1f\x7f]/.test(value) || path.isAbsolute(value)) throw fail(400, "请使用项目内的相对路径");
  if (!value && allowRoot) return "";
  const parts = value.split("/");
  if (!value || parts.length > 64 || parts.some(part => !part || part === "." || part === ".." || /[. ]$/.test(part))) throw fail(400, "项目相对路径无效");
  if (parts.some(privateName)) throw fail(403, "这个文件或目录包含私密配置，不能在文件树中读取");
  return parts.join("/");
}
function sameIdentity(a, b) { return a && b && a.dev === b.dev && a.ino === b.ino && a.ino !== 0 && a.isDirectory() === b.isDirectory() && a.isFile() === b.isFile(); }
function mappedFailure(error) {
  if (error && error.statusCode) return error;
  if (error && ["ENOENT", "ENOTDIR"].includes(error.code)) return fail(404, "文件或目录不存在");
  if (error && ["EACCES", "EPERM", "ELOOP"].includes(error.code)) return fail(403, "没有权限读取这个文件或目录");
  return fail(409, "无法确认文件状态，请刷新后重试");
}
function checkedLocation(root, rel) {
  if (typeof root !== "string" || !path.isAbsolute(root) || privateName(path.basename(root))) throw fail(403, "会话没有可浏览的项目路径");
  const resolved = path.resolve(root), target = path.resolve(resolved, rel || "");
  const rootParts = resolved.slice(path.parse(resolved).root.length).split(path.sep).filter(Boolean);
  if (rootParts.some(part => PRIVATE_DIRS.has(part.toLowerCase()))) throw fail(403, "不能浏览私密配置或应用数据目录");
  let current = path.parse(resolved).root;
  const chain = [];
  for (const part of rootParts.concat(rel ? rel.split("/") : [])) {
    current = path.join(current, part);
    const stat = fs.lstatSync(current);
    if (stat.isSymbolicLink()) throw fail(403, "文件树不跟随符号链接或目录联接");
    if (current !== target && !stat.isDirectory()) throw fail(404, "目录不存在");
    chain.push({ file: current, stat });
  }
  const inside = assertInsideAuthorized(resolved, target);
  if (!inside.ok) throw fail(403, "文件路径超出了当前项目");
  // Native realpath expands aliases on Windows; check its canonical name too.
  const canonicalRoot = fs.realpathSync.native(resolved);
  if (canonicalRoot.slice(path.parse(canonicalRoot).root.length).split(path.sep).some(part => PRIVATE_DIRS.has(part.toLowerCase()))) throw fail(403, "不能浏览私密配置或应用数据目录");
  const canonicalRel = path.relative(canonicalRoot, inside.realPath);
  if (canonicalRel.split(path.sep).filter(Boolean).some(privateName)) throw fail(403, "这个文件包含私密配置，不能读取");
  const stat = chain.length ? chain[chain.length - 1].stat : fs.lstatSync(target);
  return { root: resolved, target, stat, chain, realPath: inside.realPath };
}
function verifyLocation(location) {
  for (const item of location.chain) {
    const after = fs.lstatSync(item.file);
    if (after.isSymbolicLink() || !sameIdentity(item.stat, after)) throw fail(409, "目录已变化，请刷新后重试");
  }
  const inside = assertInsideAuthorized(location.root, location.target);
  if (!inside.ok || inside.realPath !== location.realPath) throw fail(409, "文件路径已变化，请刷新后重试");
}
function listProjectTree(root, options = {}) {
  const rel = relativeProjectPath(options.path == null ? "" : options.path, true);
  const offset = options.offset == null ? 0 : Number(options.offset), limit = options.limit == null ? TREE_LIMITS.pageSize : Number(options.limit);
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > TREE_LIMITS.maxEntries || !Number.isSafeInteger(limit) || limit < 1 || limit > TREE_LIMITS.maxPageSize) throw fail(400, "文件树分页参数无效");
  if (offset && !/^[a-f0-9]{64}$/.test(options.revision || "")) throw fail(400, "加载更多需要目录版本，请先刷新");
  try {
    const location = checkedLocation(root, rel);
    if (!location.stat.isDirectory()) throw fail(400, "此路径不是目录");
    const rows = [], started = Date.now(); let scanned = 0, truncated = false;
    const dir = fs.opendirSync(location.target);
    try {
      for (;;) {
        if (scanned >= TREE_LIMITS.maxEntries || Date.now() - started >= TREE_LIMITS.maxWalkMs) { truncated = true; break; }
        const entry = dir.readSync(); if (!entry) break;
        scanned++;
        if (privateName(entry.name) || entry.isSymbolicLink()) continue;
        const entryRel = rel ? rel + "/" + entry.name : entry.name;
        // Skip names which cannot be requested safely on every supported platform.
        try { relativeProjectPath(entryRel); } catch (error) { if ([400, 403].includes(error.statusCode)) continue; throw error; }
        let stat;
        try { stat = fs.lstatSync(path.join(location.target, entry.name)); }
        catch (error) { if (error.code === "ENOENT") throw fail(409, "目录已变化，请刷新后重试"); throw error; }
        if (stat.isSymbolicLink() || !stat.isFile() && !stat.isDirectory()) continue;
        rows.push({ name: entry.name, path: entryRel, kind: stat.isDirectory() ? "directory" : "file", ...(stat.isFile() ? { size: stat.size } : {}), identity: [stat.dev, stat.ino, stat.size, stat.mtimeMs] });
      }
    } finally { dir.closeSync(); }
    verifyLocation(location);
    const after = fs.lstatSync(location.target);
    if (after.mtimeMs !== location.stat.mtimeMs) throw fail(409, "目录已变化，请刷新后重试");
    rows.sort((a, b) => (a.kind === b.kind ? 0 : a.kind === "directory" ? -1 : 1) || a.name.localeCompare(b.name) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const revision = crypto.createHash("sha256").update(JSON.stringify([location.stat.dev, location.stat.ino, rows])).digest("hex");
    if (offset && options.revision !== revision) throw fail(409, "目录已变化，请刷新后重新加载");
    const selected = rows.slice(offset, offset + limit).map(({ identity, ...entry }) => entry), next = offset + selected.length;
    return { path: rel, entries: selected, hasMore: next < rows.length, nextOffset: next < rows.length ? next : null, revision, truncated,
      policy: { scope: "single-directory", privatePathsHidden: true, followLinks: false, respectGitignore: false },
      ...(truncated ? { note: "此目录超过读取预算，仅显示已读取的部分；请进入更小的目录查看。" } : {}) };
  } catch (error) { throw mappedFailure(error); }
}
function imageMime(bytes) {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return "image/jpeg";
  if (/^GIF8[79]a$/.test(bytes.subarray(0, 6).toString("ascii"))) return "image/gif";
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
  if (bytes.length >= 6 && bytes.subarray(0, 4).equals(Buffer.from([0, 0, 1, 0]))) return "image/x-icon";
  return null;
}
// Shorthand links search source entries only, as the attachment index does.
// Exact paths never use this policy and remain readable even when ignored.
const BASENAME_LIMITS = Object.freeze({ maxEntries: 20000, maxDirectories: 1024, maxWalkMs: 2000, maxCandidates: 50 });
const BASENAME_SKIP_DIRS = new Set([...SKIP_DIRS].map(name => name.toLowerCase()));
function resolveProjectBasename(root, name) {
  const candidates = [], directories = [], sameNames = [], started = Date.now(); let scanned = 0, complete = true;
  const policy = { scope: "project-source", rootGitignore: true, skipDependenciesAndBuilds: true, followLinks: false };
  const unresolved = (reason, message) => {
    const error = fail(409, message);
    error.code = "PROJECT_FILE_RESOLUTION";
    error.fileResolution = { requestedPath: name, candidates: candidates.slice().sort(), complete, reason, ...policy };
    return error;
  };
  let rules = [], ignoreRevision = null, ignoreLocation = null;
  try {
    ignoreLocation = checkedLocation(root, ".gitignore");
    const ignore = readProjectFile(root, ".gitignore");
    if (ignore.kind !== "text") throw Error("unreadable ignore");
    const parsed = parseGitignore(ignore.text);
    if (ignore.size > 64 * 1024 || parsed.rules.length > 256 || parsed.unsupported.length || parsed.rules.some(rule =>
      rule.pattern.length > 512 || /[\\\[\]?\s]/.test(rule.pattern) || rule.pattern.split("/").filter(part => part === "**").length > 2)) throw Error("unsupported ignore");
    rules = parsed.rules;
    ignoreRevision = ignore.revision;
  } catch (error) {
    if (mappedFailure(error).statusCode !== 404) { complete = false; throw unresolved("incomplete", "无法安全核对项目忽略规则，请使用完整相对路径"); }
  }
  function walk(rel) {
    if (!complete) return;
    if (Date.now() - started >= BASENAME_LIMITS.maxWalkMs || directories.length >= BASENAME_LIMITS.maxDirectories) { complete = false; return; }
    const location = checkedLocation(root, rel);
    directories.push(location);
    const dir = fs.opendirSync(location.target);
    try {
      for (;;) {
        if (Date.now() - started >= BASENAME_LIMITS.maxWalkMs || scanned >= BASENAME_LIMITS.maxEntries) { complete = false; break; }
        const entry = dir.readSync(); if (!entry) break;
        scanned++;
        if (privateName(entry.name) || entry.isSymbolicLink()) continue;
        const entryRel = rel ? rel + "/" + entry.name : entry.name;
        try { relativeProjectPath(entryRel); } catch (error) { if ([400, 403].includes(error.statusCode)) continue; throw error; }
        if (entry.isDirectory() && BASENAME_SKIP_DIRS.has(entry.name.toLowerCase()) || isIgnored(entryRel, entry.isDirectory(), rules)) continue;
        const stat = fs.lstatSync(path.join(location.target, entry.name));
        if (stat.isSymbolicLink()) continue;
        if (stat.isDirectory()) { walk(entryRel); if (!complete) break; }
        else if (stat.isFile() && (process.platform === "win32" ? entry.name.toLowerCase() === name.toLowerCase() : entry.name === name)) {
          sameNames.push({ target: path.join(location.target, entry.name), stat });
          if (stat.nlink === 1) candidates.push(entryRel);
          if (sameNames.length >= BASENAME_LIMITS.maxCandidates) { complete = false; break; }
        }
      }
    } finally { dir.closeSync(); }
  }
  try {
    walk("");
    for (const location of directories) {
      verifyLocation(location);
      const after = fs.lstatSync(location.target);
      if (after.mtimeMs !== location.stat.mtimeMs || after.ctimeMs !== location.stat.ctimeMs) throw fail(409, "搜索期间目录已变化，请使用完整路径或重试");
    }
    // A hardlink excluded as unreadable may become independent when another
    // link outside this project disappears, without touching its parent dir.
    for (const item of sameNames) {
      const after = fs.lstatSync(item.target), before = item.stat;
      if (!sameIdentity(before, after) || after.nlink !== before.nlink || after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) throw fail(409, "搜索期间同名文件已变化，请重新打开");
    }
    let afterIgnore = null;
    try { afterIgnore = readProjectFile(root, ".gitignore").revision; } catch (error) { if (error.statusCode !== 404) throw error; }
    if (ignoreLocation) {
      verifyLocation(ignoreLocation);
      const after = fs.lstatSync(ignoreLocation.target), before = ignoreLocation.stat;
      if (after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs || after.nlink !== 1) throw fail(409, "搜索期间忽略文件已变化，请重新打开");
    }
    if (afterIgnore !== ignoreRevision) throw fail(409, "搜索期间忽略规则已变化，请重新打开");
  } catch (error) {
    complete = false;
    throw unresolved("incomplete", "文件搜索未能完整核对安全目录，请使用完整相对路径");
  }
  if (!complete) throw unresolved("incomplete", "文件搜索超过安全预算，无法确认唯一文件；请使用完整相对路径");
  if (candidates.length > 1) throw unresolved("ambiguous", "项目中有多个同名文件，请选择完整路径");
  if (!candidates.length) throw fail(404, "项目源码范围内未找到这个文件；请使用完整相对路径（简写搜索跳过依赖、构建和根忽略规则匹配项）");
  return { path: candidates[0], requestedPath: name, ...policy };
}
// Inspect only the ISO BMFF header. A renamed text file, HEIC or AVIF is not
// a video. Actual codec support is determined by the browser's media decoder.
function mp4Header(rel, head, size) {
  if (typeof rel !== "string" || path.extname(rel).toLowerCase() !== ".mp4"
      || !Buffer.isBuffer(head) || head.length < 24 || !Number.isSafeInteger(size)) return false;
  const length = head.readUInt32BE(0);
  if (length < 16 || length % 4 || length + 8 > Math.min(head.length, size, 4096)
      || head.toString("latin1", 4, 8) !== "ftyp") return false;
  // Camera encoders sometimes advertise MP4 only in the compatible-brand list.
  // Skip the minor version and exclude image/audio brands even if they list isom.
  let compatible = false;
  for (let pos = 8; pos < length; pos += 4) {
    if (pos === 12) continue;
    const brand = head.toString("latin1", pos, pos + 4);
    if (!/^[ -~]{4}$/.test(brand) || /^(?:avif|avis|mif[12]|msf1|hei[cfmsx]|hev[csx]|M4[ABPR] |qt  )$/.test(brand)) return false;
    if (/^(?:isom|iso[2-9]|mp4[12]|avc1|M4V |dash)$/.test(brand)) compatible = true;
  }
  if (!compatible || !/^(?:moov|mdat|free|wide|sidx|skip|uuid|pdin|moof|styp|emsg|prft)$/.test(head.toString("latin1", length + 4, length + 8))) return false;
  const atomSize = head.readUInt32BE(length);
  if (atomSize !== 1) return atomSize === 0 || (atomSize >= 8 && atomSize <= size - length);
  if (length + 16 > head.length) return false;
  const extended = head.readBigUInt64BE(length + 8);
  return extended >= 16n && extended <= BigInt(size - length);
}

// An identity for sequential reads. Only complete text receives a content hash.
function previewIdentity(location, stat, head) {
  return crypto.createHash("sha256").update(JSON.stringify([location.realPath, stat.dev,
    stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs])).update(head).digest("hex");
}

const TEXT_PAGE_BYTES = 128 * 1024;
function previewOffset(options) {
  const raw = options.offset, revision = options.previewRevision ?? "";
  if (options.preview !== true) {
    if (raw != null || revision !== "") throw fail(400, "文件分页需要预览模式");
    return 0;
  }
  const value = raw == null || raw === "" ? 0 : raw;
  if (options.raw || !["string", "number"].includes(typeof value) || !/^(?:0|[1-9]\d{0,15})$/.test(value)
      || !Number.isSafeInteger(Number(value))) throw fail(400, "文件分页参数无效");
  const offset = Number(value);
  if ((offset !== 0 || revision !== "") && (typeof revision !== "string" || !/^[a-f0-9]{64}$/.test(revision))) {
    throw fail(400, "文件分页需要有效的预览版本，请先刷新");
  }
  return offset;
}

function readAt(fd, offset, limit) {
  const buffer = Buffer.alloc(limit);
  let read = 0;
  while (read < limit) {
    const count = fs.readSync(fd, buffer, read, limit - read, offset + read);
    if (!count) break;
    read += count;
  }
  return buffer.subarray(0, read);
}

// The extra byte after a page tells us whether it would split a UTF-8 character.
// Prefer a recent line break, but keep very long lines bounded as well.
function textPageLength(bytes) {
  if (bytes.length <= TEXT_PAGE_BYTES) return bytes.length;
  let end = TEXT_PAGE_BYTES;
  const newline = bytes.lastIndexOf(10, end - 1);
  if (newline >= end - 4096) return newline + 1;
  if (bytes[end - 1] === 13 && bytes[end] === 10) return end - 1;
  while (end > TEXT_PAGE_BYTES - 3 && (bytes[end] & 0xc0) === 0x80) end--;
  return end;
}

function verifyVideo(location, before, after) {
  if (!sameIdentity(before, after) || after.nlink !== 1 || after.size !== before.size
      || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) throw fail(409, "视频已变化，请重新打开");
  verifyLocation(location);
}

// Acquire a handle only after the relay has rechecked the session/native
// binding. No idle descriptor on metadata, rejected ranges or cancelled loads.
async function* projectVideoBytes(location, before, start, end) {
  const handle = await fs.promises.open(location.target, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    verifyVideo(location, before, await handle.stat());
    for (let pos = start; pos <= end;) {
      const buffer = Buffer.allocUnsafe(Math.min(256 * 1024, end + 1 - pos));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, pos);
      if (!bytesRead) throw fail(409, "视频读取中断，请重新打开");
      verifyVideo(location, before, await handle.stat());
      pos += bytesRead;
      yield buffer.subarray(0, bytesRead);
    }
  } finally { await handle.close(); }
}

function readProjectFile(root, value, options = {}) {
  const rel = relativeProjectPath(value);
  const offset = previewOffset(options);
  if (options.resolveBasename === true) {
    if (rel.includes("/")) throw fail(400, "简写解析只接受文件名，请用完整路径直接读取");
    // Only absence enables fallback. An existing private/link/non-file entry
    // must keep its ordinary refusal rather than bypassing it with another file.
    try { checkedLocation(root, rel); }
    catch (error) {
      if (mappedFailure(error).statusCode !== 404) throw mappedFailure(error);
      const resolved = resolveProjectBasename(root, rel);
      return { ...readProjectFile(root, resolved.path, { ...options, resolveBasename: false }), resolution: resolved };
    }
  }
  let fd;
  try {
    const location = checkedLocation(root, rel);
    if (!location.stat.isFile() || location.stat.nlink !== 1) throw fail(403, "只能读取项目内的独立普通文件");
    fd = fs.openSync(location.target, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    const before = fs.fstatSync(fd);
    if (!sameIdentity(location.stat, before) || before.nlink !== 1) throw fail(409, "文件已变化，请重新选择");
    verifyLocation(location);
    const head = readAt(fd, 0, Math.min(before.size, 4096));
    const video = mp4Header(rel, head, before.size);
    const mime = imageMime(head);
    const paged = options.preview === true && !video && !mime && before.size > TREE_LIMITS.maxTextBytes;
    const identity = video || paged ? previewIdentity(location, before, head) : null;
    if (options.previewRevision && (!paged || options.previewRevision !== identity)) throw fail(409, "文件已变化，请重新打开");
    if (video) {
      verifyVideo(location, before, fs.fstatSync(fd));
      return { path: rel, name: path.basename(rel), size: before.size, kind: "video", mime: "video/mp4", revision: identity, source: "workspace",
        ...(options.raw ? { videoBytes: (start, end) => projectVideoBytes(location, before, start, end) } : {}) };
    }
    const base = { path: rel, name: path.basename(rel), size: before.size, source: "workspace", kind: mime ? "image" : "text", mime: mime || "text/plain; charset=utf-8" };
    if (options.raw && !mime) throw fail(415, "仅支持读取已验证的图片原始内容");
    const max = mime ? TREE_LIMITS.maxImageBytes : TREE_LIMITS.maxTextBytes;
    if (!paged && before.size > max) throw fail(413, mime ? "图片超过 8 MB，无法预览" : "文件超过 2 MB，无法预览");
    if (paged && (!Number.isSafeInteger(before.size) || offset >= before.size)) throw fail(400, "文件分页位置无效");
    const limit = (paged ? Math.min(TEXT_PAGE_BYTES, before.size - offset) : before.size) + 1;
    const bytes = readAt(fd, offset, limit);
    const after = fs.fstatSync(fd);
    verifyLocation(location);
    if (!sameIdentity(before, after) || after.nlink !== 1 || after.size !== before.size
        || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs
        || bytes.length !== Math.min(before.size - offset, limit)) throw fail(409, "文件读取期间发生变化，请重试");
    if (!paged) base.revision = crypto.createHash("sha256").update(bytes).digest("hex");
    if (options.raw) return { ...base, body: bytes };
    if (mime) return base;
    if (offset && (bytes[0] & 0xc0) === 0x80) throw fail(400, "文件分页位置不在字符边界");
    const length = paged ? textPageLength(bytes) : bytes.length;
    let text;
    try {
      if (bytes.includes(0)) throw Error("binary");
      text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: offset > 0 || options.preserveBom === true }).decode(bytes.subarray(0, length));
    }
    catch (_) { return { ...base, kind: "binary", mime: "application/octet-stream" }; }
    if (paged) {
      const end = offset + length;
      return { ...base, text, previewRevision: identity, page: { offset, end, nextOffset: end < before.size ? end : null } };
    }
    return { ...base, text };
  } catch (error) { throw mappedFailure(error); }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}

// Resolve a project-relative entry to its verified real path (same rules as the
// read-only tree: no links, no private names, must stay inside the project).
function resolveProjectEntry(root, value) {
  const rel = relativeProjectPath(value == null ? "" : value, true);
  try {
    const location = checkedLocation(root, rel);
    if (!location.stat.isFile() && !location.stat.isDirectory()) throw fail(403, "只能打开项目内的普通文件或目录");
    verifyLocation(location);
    return { rel, path: location.realPath, root: location.root, kind: location.stat.isDirectory() ? "directory" : "file" };
  } catch (error) { throw mappedFailure(error); }
}

module.exports = {
  mp4Header,
  relativeProjectPath,
  resolveProjectEntry,
  DEFAULT_LIMITS,
  parseGitignore,
  isIgnored,
  listProjectFiles,
  TREE_LIMITS,
  listProjectTree,
  readProjectFile,
};
