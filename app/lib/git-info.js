"use strict";

/*
 * 只读的项目 Git 信息：GET /api/git?path=<绝对路径>
 * 只运行 rev-parse / status / log 三条命令（git -C <path> ...），每条带超时；
 * GIT_OPTIONAL_LOCKS=0 避免 status 顺手刷新索引写盘。没有 git、不是仓库、超时都不抛 500。
 */

const fs = require("fs");
const path = require("path");
const { execFile } = require("child_process");

const GIT_TIMEOUT_MS = 4000;
const GIT_MAX_BUFFER = 4 * 1024 * 1024;

function fail(status, message) {
  const err = new Error(message);
  err.statusCode = status;
  return err;
}

function firstLine(text) {
  return String(text || "").split(/\r?\n/).map((s) => s.trim()).find(Boolean) || "";
}

function runGit(cwd, args, options) {
  const opts = options || {};
  return new Promise((resolve) => {
    try {
      execFile(opts.gitCommand || "git", ["-C", cwd, ...args], {
        timeout: opts.timeoutMs || GIT_TIMEOUT_MS,
        windowsHide: true,
        maxBuffer: GIT_MAX_BUFFER,
        encoding: "utf8",
        env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" },
      }, (err, stdout, stderr) => {
        if (!err) {
          resolve({ ok: true, stdout: String(stdout || ""), stderr: String(stderr || "") });
          return;
        }
        resolve({
          ok: false,
          code: typeof err.code === "number" ? err.code : null,
          notFound: err.code === "ENOENT",
          timedOut: Boolean(err.killed) || err.signal === "SIGTERM",
          stdout: String(stdout || ""),
          stderr: String(stderr || ""),
          message: String(err.message || err),
        });
      });
    } catch (err) {
      resolve({
        ok: false,
        code: null,
        notFound: err && err.code === "ENOENT",
        timedOut: false,
        stdout: "",
        stderr: "",
        message: String(err && err.message ? err.message : err),
      });
    }
  });
}

/* `## main...origin/main [ahead 1, behind 2]`、`## No commits yet on main`、`## HEAD (no branch)` */
function parseBranchHeader(line) {
  const out = { branch: null, detached: false, upstream: null, ahead: null, behind: null };
  let s = String(line || "").replace(/^##\s?/, "").trim();
  const initial = s.match(/^(?:No commits yet on|Initial commit on)\s+(.+)$/);
  if (initial) s = initial[1].trim();
  if (/^HEAD \(no branch\)/.test(s)) {
    out.detached = true;
    return out;
  }
  const bracket = s.match(/\s\[([^\]]*)\]$/);
  if (bracket) s = s.slice(0, bracket.index).trim();
  const dots = s.indexOf("...");
  if (dots !== -1) {
    out.branch = s.slice(0, dots) || null;
    out.upstream = s.slice(dots + 3) || null;
    out.ahead = 0;
    out.behind = 0;
  } else {
    out.branch = s || null;
  }
  if (bracket) {
    const info = bracket[1];
    if (/\bgone\b/.test(info)) {
      out.ahead = null;
      out.behind = null;
    }
    const ahead = info.match(/ahead (\d+)/);
    const behind = info.match(/behind (\d+)/);
    if (ahead) out.ahead = Number(ahead[1]);
    if (behind) out.behind = Number(behind[1]);
  }
  return out;
}

function parseStatus(stdout) {
  const lines = String(stdout || "").split(/\r?\n/).filter((l) => l.length > 0);
  const header = lines[0] && lines[0].startsWith("##") ? lines.shift() : "";
  return { ...parseBranchHeader(header), changedFiles: lines.length };
}

function parseLastCommit(stdout) {
  const text = String(stdout || "").replace(/\r?\n+$/, "");
  if (!text) return null;
  const [hash, subject, at] = text.split("\x1f");
  if (!hash || !/^[0-9a-f]{7,64}$/i.test(hash.trim())) return null;
  return { hash: hash.trim(), subject: String(subject || ""), at: at ? at.trim() : null };
}

function failureText(res, what) {
  if (res.notFound) return "未找到 git 命令";
  if (res.timedOut) return `git ${what} 超时`;
  return firstLine(res.stderr) || firstLine(res.message) || `git ${what} 失败`;
}

function emptyInfo() {
  return {
    isRepo: false,
    branch: null,
    detached: false,
    upstream: null,
    dirty: null,
    changedFiles: null,
    ahead: null,
    behind: null,
    lastCommit: null,
    error: null,
  };
}

function validateProjectPath(projectPath) {
  const raw = String(projectPath == null ? "" : projectPath).trim();
  if (!raw) throw fail(400, "请提供 path 参数（项目绝对路径）");
  if (!path.isAbsolute(raw)) throw fail(400, "path 必须是绝对路径");
  let stat;
  try {
    stat = fs.statSync(raw);
  } catch (_) {
    throw fail(400, "path 不存在");
  }
  if (!stat.isDirectory()) throw fail(400, "path 必须是目录");
  return raw;
}

async function getGitInfo(projectPath, options) {
  const opts = options || {};
  const dir = validateProjectPath(projectPath);
  const run = typeof opts.run === "function"
    ? (args) => Promise.resolve(opts.run(args, dir))
    : (args) => runGit(dir, args, opts);
  const info = emptyInfo();
  const probe = await run(["rev-parse", "--is-inside-work-tree"]);
  if (!probe.ok) {
    /* 普通非仓库（not a git repository）不算错误；其余（无 git、超时、safe.directory 拒绝等）给出原因 */
    if (probe.notFound || probe.timedOut || /safe\.directory|dubious/i.test(probe.stderr || "")) {
      info.error = failureText(probe, "rev-parse");
    }
    return info;
  }
  if (String(probe.stdout || "").trim() !== "true") return info;
  info.isRepo = true;
  const [status, log] = await Promise.all([
    run(["status", "--porcelain=v1", "--branch"]),
    run(["log", "-1", "--format=%H%x1f%s%x1f%cI"]),
  ]);
  if (status.ok) {
    const parsed = parseStatus(status.stdout);
    info.branch = parsed.branch;
    info.detached = parsed.detached;
    info.upstream = parsed.upstream;
    info.ahead = parsed.ahead;
    info.behind = parsed.behind;
    info.changedFiles = parsed.changedFiles;
    info.dirty = parsed.changedFiles > 0;
  } else {
    info.error = failureText(status, "status");
  }
  if (log.ok) {
    info.lastCommit = parseLastCommit(log.stdout);
  } else if (!/does not have any commits|bad default revision|unknown revision/i.test(log.stderr || "") && !info.error) {
    /* 空仓库没有提交属正常情况 */
    if (log.notFound || log.timedOut) info.error = failureText(log, "log");
  }
  return info;
}

/* 同一路径并发请求共用一次查询 */
function createGitInfoReader(options) {
  const inflight = new Map();
  return function readGitInfo(projectPath) {
    const key = String(projectPath == null ? "" : projectPath).trim();
    if (inflight.has(key)) return inflight.get(key);
    const p = getGitInfo(projectPath, options).finally(() => inflight.delete(key));
    inflight.set(key, p);
    return p;
  };
}

module.exports = {
  GIT_TIMEOUT_MS,
  getGitInfo,
  createGitInfoReader,
  parseBranchHeader,
  parseStatus,
  parseLastCommit,
  runGit,
};
