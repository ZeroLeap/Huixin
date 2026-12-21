"use strict";

// Compare immutable Git blobs with the existing guarded file reader. Never run
// `git diff` against a working tree: its clean filters can execute project code.
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");
const { execFile } = require("node:child_process");
const { TextDecoder } = require("node:util");
const { relativeProjectPath, resolveProjectEntry, readProjectFile } = require("./workspace-files");
const LIMITS = Object.freeze({ maxFiles: 500, maxCandidates: 5000, maxDiffBytes: 256 * 1024,
  maxFileBytes: 2 * 1024 * 1024, maxContentBytes: 32 * 1024 * 1024, maxDiffCells: 200000, gitTimeoutMs: 4000,
  maxGitCommands: 64, maxDurationMs: 8000 });
const hash = value => crypto.createHash("sha256").update(value).digest("hex");
const fail = (statusCode, message) => Object.assign(new Error(message), { statusCode });
const oid = value => typeof value === "string" && /^[a-f0-9]{40,64}$/.test(value);
const text = value => {
  if (!Buffer.isBuffer(value)) return String(value || "");
  try { return new TextDecoder("utf-8", { fatal: true }).decode(value); }
  catch (_) { throw fail(409, "Git 返回了无法安全识别的 UTF-8 元数据"); }
};
const gitNull = process.platform === "win32" ? "NUL" : os.devNull;

function runner(project, options) {
  const prefix = ["--no-pager", "--no-lazy-fetch", "--literal-pathspecs", "-c", "core.fsmonitor=false", "-c", "core.quotepath=false"];
  const env = Object.fromEntries(Object.entries(options.env || process.env).filter(([key]) => !/^GIT_/i.test(key)));
  Object.assign(env, { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: gitNull, GIT_CONFIG_SYSTEM: gitNull,
    GIT_ATTR_NOSYSTEM: "1", GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1", GIT_ALLOW_PROTOCOL: "" });
  let commands = 0;
  const budgetError = () => Object.assign(fail(413, "Git 比较超过整次读取预算，未核对部分不会当作无改动"), { code: "GIT_DIFF_BUDGET" });
  return async (args, label, allowedMissing = false) => {
    if (++commands > LIMITS.maxGitCommands || options.now() >= options.deadline) throw budgetError();
    let result;
    if (typeof options.run === "function") result = await options.run([...prefix, ...args], project);
    else result = await new Promise(resolve => execFile(options.gitCommand || "git", [...prefix, "-C", project, ...args], {
      windowsHide: true, timeout: Math.max(1, Math.min(LIMITS.gitTimeoutMs, options.deadline - options.now())), maxBuffer: 4 * 1024 * 1024, encoding: "buffer", env,
    }, (error, stdout) => resolve({ ok: !error, stdout, code: error?.code, timedOut: error?.killed || error?.signal === "SIGTERM" })));
    if (!result?.ok) {
      if (allowedMissing && result?.code === 128) return null;
      throw fail(409, result?.code === "ENOENT" ? "未找到 git 命令" : result?.code === 129 ? "当前 Git 不支持安全只读比较所需的参数（含 --no-lazy-fetch）" : result?.timedOut ? `Git ${label}超时，请重试` : `Git ${label}失败；请核对仓库状态`);
    }
    return result.stdout == null ? Buffer.alloc(0) : Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.from(String(result.stdout));
  };
}

function parseTree(buffer) {
  const result = new Map();
  for (const row of text(buffer).split("\0")) {
    if (!row) continue;
    const tab = row.indexOf("\t"), meta = row.slice(0, tab).trim().split(/\s+/);
    if (tab < 0 || meta.length < 4 || !oid(meta[2])) throw fail(409, "Git 文件目录格式无效");
    result.set(row.slice(tab + 1), { mode: meta[0], type: meta[1], oid: meta[2], size: /^\d+$/.test(meta[3]) ? Number(meta[3]) : null });
  }
  return result;
}

// Validate every existing ancestor, including the leaf. Missing historical paths
// are allowed; links, private names and hardlinks are never followed/read.
function checkedPath(project, rel, checkBudget = () => {}) {
  relativeProjectPath(rel);
  let current = "", missing = false;
  for (const component of rel.split("/")) {
    checkBudget();
    current = current ? current + "/" + component : component;
    if (missing) continue;
    let stat;
    try { stat = fs.lstatSync(path.join(project, current)); }
    catch (error) { if (["ENOENT", "ENOTDIR"].includes(error.code)) { missing = true; continue; } throw fail(403, "没有权限读取这个路径"); }
    if (stat.isSymbolicLink() || stat.isFile() && stat.nlink !== 1) throw fail(403, "Git 比较不读取符号链接、目录联接或硬链接");
    const entry = resolveProjectEntry(project, current);
    if (current !== rel && entry.kind !== "directory") throw fail(403, "Git 比较路径的父级不是目录");
  }
  return !missing;
}

function lineDiff(before, after, file, limits = LIMITS) {
  const normalize = value => String(value).replace(/\r\n/g, "\n");
  const aText = normalize(before), bText = normalize(after);
  if (aText === bText) return { adds: 0, dels: 0, diff: "", truncated: false,
    ...(before !== after ? { note: "仅换行格式变化；逐行差异按 LF 规范化显示" } : {}) };
  const lines = value => value ? value.split("\n").slice(0, value.endsWith("\n") ? -1 : undefined) : [];
  const a = lines(aText), b = lines(bText), trace = [], v = new Map([[1, 0]]);
  let operations = null;
  outer: for (let d = 0; d <= a.length + b.length; d++) {
    if ((d + 1) * (d + 1) > limits.maxDiffCells) break;
    trace.push(new Map(v));
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || k !== d && (v.get(k - 1) ?? -1) < (v.get(k + 1) ?? -1) ? (v.get(k + 1) || 0) : (v.get(k - 1) || 0) + 1;
      let y = x - k;
      while (x < a.length && y < b.length && a[x] === b[y]) { x++; y++; }
      v.set(k, x);
      if (x < a.length || y < b.length) continue;
      operations = [];
      for (let depth = trace.length - 1; depth >= 0; depth--) {
        const old = trace[depth], diagonal = x - y;
        const previous = diagonal === -depth || diagonal !== depth && (old.get(diagonal - 1) ?? -1) < (old.get(diagonal + 1) ?? -1) ? diagonal + 1 : diagonal - 1;
        const px = old.get(previous) || 0, py = px - previous;
        while (x > px && y > py) { operations.push([" ", a[x - 1]]); x--; y--; }
        if (depth) { if (x === px) { operations.push(["+", b[y - 1]]); y--; } else { operations.push(["-", a[x - 1]]); x--; } }
      }
      operations.reverse(); break outer;
    }
  }
  if (!operations) return { adds: null, dels: null, diff: "", truncated: true, note: "文件已变化，但超过逐行比较预算；差异未生成" };
  // A final newline is a real change even if all displayed line values match.
  if (aText.endsWith("\n") !== bText.endsWith("\n") && a.length && b.length && operations.at(-1)?.[0] === " ") {
    const last = operations.pop()[1]; operations.push(["-", last], ["+", last]);
  }
  const adds = operations.filter(x => x[0] === "+").length, dels = operations.filter(x => x[0] === "-").length;
  const changeIndexes = operations.flatMap((op, i) => op[0] === " " ? [] : [i]);
  const ranges = [];
  for (const index of changeIndexes) {
    const start = Math.max(0, index - 3), end = Math.min(operations.length, index + 4), previous = ranges.at(-1);
    if (previous && start <= previous[1]) previous[1] = Math.max(previous[1], end); else ranges.push([start, end]);
  }
  const oldPrefix = [0], newPrefix = [0];
  for (const op of operations) { oldPrefix.push(oldPrefix.at(-1) + (op[0] === "+" ? 0 : 1)); newPrefix.push(newPrefix.at(-1) + (op[0] === "-" ? 0 : 1)); }
  let diff = `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n`;
  for (const [start, end] of ranges) {
    const oldCount = oldPrefix[end] - oldPrefix[start], newCount = newPrefix[end] - newPrefix[start];
    diff += `@@ -${oldPrefix[start] + (oldCount ? 1 : 0)},${oldCount} +${newPrefix[start] + (newCount ? 1 : 0)},${newCount} @@\n`;
    for (let i = start; i < end; i++) {
      const op = operations[i]; diff += op[0] + op[1] + "\n";
      const oldEof = op[0] !== "+" && oldPrefix[i + 1] === a.length && !aText.endsWith("\n");
      const newEof = op[0] !== "-" && newPrefix[i + 1] === b.length && !bText.endsWith("\n");
      if (oldEof || newEof) diff += "\\ No newline at end of file\n";
    }
  }
  if (Buffer.byteLength(diff) > limits.maxDiffBytes) return { adds, dels, diff: "", truncated: true, note: "文件已变化，但差异超过 256 KiB；未返回不完整补丁" };
  return { adds, dels, diff, truncated: false };
}

async function getGitDiff(project, params = {}, options = {}) {
  const now = typeof options.now === "function" ? options.now : Date.now;
  const deadline = now() + LIMITS.maxDurationMs;
  const checkBudget = () => { if (now() >= deadline) throw Object.assign(fail(413, "Git 比较超过整次读取预算，未核对部分不会当作无改动"), { code: "GIT_DIFF_BUDGET" }); };
  if (!params || typeof params !== "object" || Array.isArray(params) || Object.keys(params).some(key => !["scope", "baseRef", "path", "expectedHeadRevision", "expectedBaseRevision", "expectedWorkspaceRevision"].includes(key))) throw fail(400, "Git 比较参数无效");
  const scope = params.scope || "workspace";
  if (!["workspace", "branch"].includes(scope)) throw fail(400, "Git 比较范围无效");
  const baseRef = scope === "branch" ? params.baseRef || "origin/main" : "HEAD";
  if (typeof baseRef !== "string" || baseRef.length > 160 || !/^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/.test(baseRef) || baseRef.includes("..")) throw fail(400, "比较分支名无效");
  for (const key of ["expectedHeadRevision", "expectedBaseRevision"]) if (params[key] != null && !oid(params[key])) throw fail(400, "Git 比较版本无效");
  if (params.expectedWorkspaceRevision != null && !/^[a-f0-9]{64}$/.test(params.expectedWorkspaceRevision)) throw fail(400, "工作区比较版本无效");
  if (typeof project !== "string" || !path.isAbsolute(project)) throw fail(400, "会话没有有效项目目录");
  resolveProjectEntry(project, "");
  if (params.path != null) checkedPath(project, params.path, checkBudget);
  const run = runner(project, { ...options, deadline, now });
  const inside = await run(["rev-parse", "--is-inside-work-tree"], "仓库核对");
  if (text(inside).trim() !== "true") throw fail(409, "当前项目不是 Git 工作区");
  const worktree = text(await run(["rev-parse", "--show-toplevel"], "工作区归属核对")).trim();
  let canonicalWorktree;
  try { canonicalWorktree = fs.realpathSync(worktree); } catch (_) { throw fail(409, "无法确认 Git 工作区归属"); }
  const relProject = path.relative(canonicalWorktree, fs.realpathSync(project));
  if (relProject === ".." || relProject.startsWith(".." + path.sep) || path.isAbsolute(relProject)) throw fail(403, "Git 工作区不属于当前会话项目");
  const revision = async ref => { const value = await run(["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`], "提交核对", true); const id = text(value).trim(); return oid(id) ? id : null; };
  const headRevision = await revision("HEAD");
  if (!headRevision) throw fail(409, "当前仓库没有可比较的 HEAD 提交");
  let baseRevision = headRevision;
  if (scope === "branch") {
    const requested = await revision(baseRef); if (!requested) throw fail(400, "比较分支不存在或不是提交；不会自动拉取远程分支");
    baseRevision = text(await run(["merge-base", requested, headRevision], "共同基线核对")).trim();
    if (!oid(baseRevision)) throw fail(409, "无法确认分支共同基线");
  }
  if (params.expectedHeadRevision && params.expectedHeadRevision !== headRevision || params.expectedBaseRevision && params.expectedBaseRevision !== baseRevision) throw fail(409, "Git 比较基线已变化，请刷新文件列表");
  const tree = async id => parseTree(await run(["ls-tree", "-r", "-z", "-l", id, "--", "."], "文件目录读取"));
  const base = await tree(baseRevision), target = scope === "branch" ? await tree(headRevision) : null;
  const paths = new Set([...base.keys(), ...(target?.keys() || [])]), skipWorktree = new Set();
  if (scope === "workspace") {
    for (const row of text(await run(["ls-files", "-v", "--cached", "--others", "--exclude-standard", "-z", "--", "."], "工作区目录读取")).split("\0")) {
      if (!row) continue;
      if (!/^[a-zA-Z?] /.test(row)) throw fail(409, "Git 工作区目录格式无效");
      const value = row.slice(2);
      if (/^[sS] /.test(row)) skipWorktree.add(value); else paths.add(value);
    }
    for (const value of skipWorktree) paths.delete(value);
    if (params.path && skipWorktree.has(params.path)) throw fail(409, "此文件带有 sparse/skip-worktree 标记，不参与当前磁盘内容比较");
  }
  const allPaths = [...paths].sort(), safePaths = [], state = []; let hidden = 0, truncated = allPaths.length > LIMITS.maxCandidates;
  for (const rel of allPaths.slice(0, LIMITS.maxCandidates)) {
    checkBudget();
    try { const exists = checkedPath(project, rel, checkBudget); const stat = exists ? fs.lstatSync(path.join(project, rel)) : null;
      safePaths.push(rel); state.push([rel, stat && [String(stat.dev), String(stat.ino), stat.size, stat.mtimeMs, stat.ctimeMs, stat.mode]]);
    } catch (error) { if ([400, 403].includes(error.statusCode)) { hidden++; continue; } throw error; }
  }
  const initialState = JSON.stringify(state), files = []; let readBytes = 0, requested = null;
  const workspaceRevision = scope === "workspace" ? hash(JSON.stringify([headRevision, baseRevision, state])) : null;
  if (params.expectedWorkspaceRevision && params.expectedWorkspaceRevision !== workspaceRevision) throw fail(409, "工作区内容已变化，请刷新文件列表");
  const readBlob = async entry => {
    if (!entry) return { exists: false, text: "", revision: null, binary: false };
    if (entry.type !== "blob" || !["100644", "100755"].includes(entry.mode)) return { exists: true, unsupported: true };
    if (entry.size == null || entry.size > LIMITS.maxFileBytes || readBytes + entry.size > LIMITS.maxContentBytes) return { exists: true, limited: true };
    const body = await run(["cat-file", "blob", entry.oid], "文件快照读取"); readBytes += body.length;
    if (body.length !== entry.size) throw fail(409, "Git 文件快照大小不一致，请刷新");
    let value; try { if (body.includes(0)) throw Error("binary"); value = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(body); } catch (_) { return { exists: true, binary: true, revision: hash(body) }; }
    return { exists: true, text: value, binary: false, revision: hash(body) };
  };
  const selectedPaths = params.path == null ? safePaths : safePaths.filter(value => value === params.path);
  let comparedPaths = 0;
  for (const rel of selectedPaths) {
    comparedPaths++;
    if (now() >= deadline) { truncated = true; break; }
    const before = base.get(rel), after = target?.get(rel);
    if (scope === "branch" && before?.oid === after?.oid && before?.mode === after?.mode) continue;
    let old, current;
    if (scope === "branch") {
      try { old = await readBlob(before); current = await readBlob(after); }
      catch (error) { if (error.code === "GIT_DIFF_BUDGET") { truncated = true; break; } throw error; }
    }
    else {
      const exists = checkedPath(project, rel, checkBudget);
      if (!exists) current = { exists: false, text: "", revision: null, binary: false };
      else {
        const stat = fs.lstatSync(path.join(project, rel));
        if (!stat.isFile()) current = { exists: true, unsupported: true };
        else if (stat.size > LIMITS.maxFileBytes || readBytes + stat.size > LIMITS.maxContentBytes) current = { exists: true, limited: true };
        else { const file = readProjectFile(project, rel, { preserveBom: true }); readBytes += file.size;
          current = { exists: true, text: file.text, binary: file.kind !== "text", revision: file.revision || (typeof file.text === "string" ? hash(file.text) : null) }; }
      }
      // An unchanged UTF-8 file needs no cat-file child process. Construct its
      // Git blob identity locally; no clean filter or object write is involved.
      if (before && typeof current.text === "string") {
        const bytes = Buffer.from(current.text), gitHash = crypto.createHash(headRevision.length === 64 ? "sha256" : "sha1")
          .update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
        if (gitHash === before.oid) continue;
      }
      try { old = await readBlob(before); }
      catch (error) { if (error.code === "GIT_DIFF_BUDGET") { truncated = true; break; } throw error; }
    }
    if (!old.exists && !current.exists || old.revision && old.revision === current.revision && old.exists === current.exists && (scope === "workspace" || before?.mode === after?.mode)) continue;
    let result;
    if (old.unsupported || current.unsupported) result = { adds: null, dels: null, diff: "", note: "子模块或非普通文件不支持内容比较", binary: false, truncated: false };
    else if (old.limited || current.limited) result = { adds: null, dels: null, diff: "", note: "文件超过 2 MiB 或比较总预算，内容变化尚未核对", binary: false, truncated: true };
    else if (old.binary || current.binary) result = { adds: null, dels: null, diff: "", note: "二进制文件不支持逐行差异", binary: true, truncated: false };
    else result = lineDiff(old.text || "", current.text || "", rel);
    if (result.diff && !old.exists) result.diff = result.diff.replace(`--- a/${rel}\n`, "--- /dev/null\n");
    if (result.diff && !current.exists) result.diff = result.diff.replace(`+++ b/${rel}\n`, "+++ /dev/null\n");
    if (!result.diff && !result.note && !old.exists) result.note = "新增空文件，0 行内容差异";
    if (!result.diff && !result.note && !current.exists) result.note = "删除空文件，0 行内容差异";
    const status = !old.exists ? "A" : !current.exists ? "D" : old.limited || current.limited ? "unknown" : "M";
    if (!result.diff && !result.note && old.exists && current.exists) result.note = "文件字节或模式变化；当前没有可显示的逐行差异";
    const record = { path: rel, status, adds: result.adds, dels: result.dels, binary: !!result.binary, ...(result.note ? { note: result.note } : {}) };
    files.push(record); truncated ||= result.truncated;
    if (rel === params.path) requested = { ...result, files: [{ ...record, diff: result.diff }] };
    if (files.length >= LIMITS.maxFiles && params.path == null) { truncated ||= comparedPaths < selectedPaths.length; break; }
  }
  try { if (await revision("HEAD") !== headRevision) throw fail(409, "Git HEAD 在比较期间发生变化，请刷新"); }
  catch (error) { if (error.code === "GIT_DIFF_BUDGET") throw fail(413, "Git 比较已到预算上限，无法完成最终版本核对，请缩小项目或重试"); throw error; }
  const finalState = scope === "workspace" ? JSON.stringify(safePaths.map(rel => { checkBudget(); const exists = checkedPath(project, rel, checkBudget), stat = exists ? fs.lstatSync(path.join(project, rel)) : null; return [rel, stat && [String(stat.dev), String(stat.ino), stat.size, stat.mtimeMs, stat.ctimeMs, stat.mode]]; })) : initialState;
  if (scope === "workspace" && finalState !== initialState) throw fail(409, "文件在比较期间发生变化，请重试");
  if (params.path != null && !requested) throw fail(404, "此比较范围没有该文件的差异，或文件超出目录预算");
  truncated ||= files.length > LIMITS.maxFiles;
  const note = [scope === "workspace" ? "仅比较当前文件内容，不含可执行权限位变更" : "", skipWorktree.size ? "sparse/skip-worktree 文件未比较，不当作磁盘删除" : "", hidden ? "私密路径或不安全链接已隐藏" : "", truncated ? "仅显示预算内可核对的文件；超限部分没有被当作无改动" : ""].filter(Boolean).join("；");
  return { scope, baseRef, baseRevision, headRevision, workspaceRevision, lineEndings: "crlf-normalized", modeComparison: scope === "branch" ? "committed" : "content-only",
    comparison: scope === "branch" ? `${baseRef} merge-base → HEAD（不含工作区）` : "HEAD → 当前工作区（含安全未跟踪文件）",
    files: files.slice(0, LIMITS.maxFiles), truncated, limits: LIMITS, ...(note ? { note } : {}),
    ...(requested ? { ...requested, truncated: truncated || requested.truncated, ...(requested.note ? { note: requested.note } : note ? { note } : {}) } : {}) };
}

module.exports = { getGitDiff, lineDiff, LIMITS };
