"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const http = require("http");
const path = require("path");
const { tmpDir } = require("./helpers");
const { createRelay } = require("../lib/relay");
const { createAppServer } = require("../lib/http");
const {
  getGitInfo,
  createGitInfoReader,
  parseBranchHeader,
  parseStatus,
  parseLastCommit,
  runGit,
  GIT_TIMEOUT_MS,
} = require("../lib/git-info");

/* 假 git：按子命令返回固定结果，测试不启动真实 git */
function fakeGit(map) {
  const calls = [];
  return {
    calls,
    run(args) {
      calls.push(args.join(" "));
      const res = map[args[0]];
      return typeof res === "function" ? res(args) : res;
    },
  };
}

const NOT_A_REPO = { ok: false, code: 128, stdout: "", stderr: "fatal: not a git repository (or any of the parent directories): .git\n" };
const HASH = "a8c930c24d646393fd1f3458bf75871fef63e2f7";

test("branch header parsing covers upstream, ahead/behind, gone, unborn and detached", () => {
  assert.deepEqual(parseBranchHeader("## main...origin/main [ahead 2, behind 1]"), {
    branch: "main", detached: false, upstream: "origin/main", ahead: 2, behind: 1,
  });
  assert.deepEqual(parseBranchHeader("## main...origin/main"), {
    branch: "main", detached: false, upstream: "origin/main", ahead: 0, behind: 0,
  });
  assert.deepEqual(parseBranchHeader("## feature/x"), {
    branch: "feature/x", detached: false, upstream: null, ahead: null, behind: null,
  });
  assert.deepEqual(parseBranchHeader("## main...origin/main [gone]"), {
    branch: "main", detached: false, upstream: "origin/main", ahead: null, behind: null,
  });
  assert.deepEqual(parseBranchHeader("## No commits yet on main"), {
    branch: "main", detached: false, upstream: null, ahead: null, behind: null,
  });
  assert.deepEqual(parseBranchHeader("## HEAD (no branch)"), {
    branch: null, detached: true, upstream: null, ahead: null, behind: null,
  });
  assert.equal(parseStatus("## main\n M a.txt\n?? b.txt\nR  c.txt -> d.txt\n").changedFiles, 3);
  assert.equal(parseStatus("## main\n").changedFiles, 0);
  assert.deepEqual(parseLastCommit(`${HASH}\x1f修复 登录\x1f2026-10-13T01:26:22+08:00\n`), {
    hash: HASH, subject: "修复 登录", at: "2026-10-13T01:26:22+08:00",
  });
  assert.equal(parseLastCommit(""), null);
  assert.equal(parseLastCommit("not-a-hash\x1fx\x1fy"), null);
});

test("getGitInfo reports a dirty repo with upstream and last commit", async () => {
  const dir = tmpDir("git-repo");
  const git = fakeGit({
    "rev-parse": { ok: true, stdout: "true\n" },
    status: { ok: true, stdout: "## main...origin/main [ahead 2, behind 1]\n M a.txt\n?? b.txt\n" },
    log: { ok: true, stdout: `${HASH}\x1f修复 登录\x1f2026-10-13T01:26:22+08:00\n` },
  });
  const info = await getGitInfo(dir, { run: git.run });
  assert.deepEqual(info, {
    isRepo: true,
    branch: "main",
    detached: false,
    upstream: "origin/main",
    dirty: true,
    changedFiles: 2,
    ahead: 2,
    behind: 1,
    lastCommit: { hash: HASH, subject: "修复 登录", at: "2026-10-13T01:26:22+08:00" },
    error: null,
  });
  assert.deepEqual(git.calls, [
    "rev-parse --is-inside-work-tree",
    "status --porcelain=v1 --branch",
    "log -1 --format=%H%x1f%s%x1f%cI",
  ], "only read-only commands are used");
});

test("getGitInfo: non-repo, missing git, timeout, empty repo and status failure never throw", async () => {
  const dir = tmpDir("git-cases");
  const notRepo = fakeGit({ "rev-parse": NOT_A_REPO });
  const plain = await getGitInfo(dir, { run: notRepo.run });
  assert.equal(plain.isRepo, false);
  assert.equal(plain.error, null);
  assert.equal(plain.branch, null);
  assert.equal(plain.dirty, null);
  assert.equal(plain.lastCommit, null);
  assert.equal(notRepo.calls.length, 1);

  const noGit = await getGitInfo(dir, { run: fakeGit({ "rev-parse": { ok: false, notFound: true, stdout: "", stderr: "" } }).run });
  assert.equal(noGit.isRepo, false);
  assert.equal(noGit.error, "未找到 git 命令");

  const slow = await getGitInfo(dir, { run: fakeGit({ "rev-parse": { ok: false, timedOut: true, stdout: "", stderr: "" } }).run });
  assert.equal(slow.isRepo, false);
  assert.match(slow.error, /超时/);

  const insideGitDir = await getGitInfo(dir, { run: fakeGit({ "rev-parse": { ok: true, stdout: "false\n" } }).run });
  assert.equal(insideGitDir.isRepo, false);

  const empty = await getGitInfo(dir, {
    run: fakeGit({
      "rev-parse": { ok: true, stdout: "true\n" },
      status: { ok: true, stdout: "## No commits yet on main\n" },
      log: { ok: false, code: 128, stdout: "", stderr: "fatal: your current branch 'main' does not have any commits yet\n" },
    }).run,
  });
  assert.equal(empty.isRepo, true);
  assert.equal(empty.branch, "main");
  assert.equal(empty.dirty, false);
  assert.equal(empty.changedFiles, 0);
  assert.equal(empty.lastCommit, null);
  assert.equal(empty.error, null);

  const detached = await getGitInfo(dir, {
    run: fakeGit({
      "rev-parse": { ok: true, stdout: "true\n" },
      status: { ok: true, stdout: "## HEAD (no branch)\n" },
      log: { ok: true, stdout: `${HASH}\x1fx\x1f2026-10-13T00:00:00Z\n` },
    }).run,
  });
  assert.equal(detached.branch, null);
  assert.equal(detached.detached, true);

  const broken = await getGitInfo(dir, {
    run: fakeGit({
      "rev-parse": { ok: true, stdout: "true\n" },
      status: { ok: false, code: 128, stdout: "", stderr: "fatal: index file corrupt\n" },
      log: { ok: true, stdout: `${HASH}\x1fx\x1f2026-10-13T00:00:00Z\n` },
    }).run,
  });
  assert.equal(broken.isRepo, true);
  assert.equal(broken.dirty, null);
  assert.equal(broken.changedFiles, null);
  assert.equal(broken.error, "fatal: index file corrupt");
  assert.equal(broken.lastCommit.hash, HASH);
});

test("path validation: required, absolute, existing directory (400)", async () => {
  const dir = tmpDir("git-validate");
  const file = path.join(dir, "file.txt");
  fs.writeFileSync(file, "x", "utf8");
  const run = () => { throw new Error("git must not run for invalid paths"); };
  const is400 = (pattern) => (err) => err.statusCode === 400 && pattern.test(err.message);
  await assert.rejects(getGitInfo("", { run }), is400(/path/));
  await assert.rejects(getGitInfo(undefined, { run }), is400(/path/));
  await assert.rejects(getGitInfo("relative/dir", { run }), is400(/绝对路径/));
  await assert.rejects(getGitInfo(path.join(dir, "missing"), { run }), is400(/不存在/));
  await assert.rejects(getGitInfo(file, { run }), is400(/目录/));
});

test("a missing git executable resolves isRepo:false instead of failing; timeout default is 4s", async () => {
  const dir = tmpDir("git-missing");
  assert.equal(GIT_TIMEOUT_MS, 4000);
  const res = await runGit(dir, ["--version"], { gitCommand: "agent-relay-no-such-git-binary" });
  assert.equal(res.ok, false);
  assert.equal(res.notFound, true);
  const info = await getGitInfo(dir, { gitCommand: "agent-relay-no-such-git-binary" });
  assert.equal(info.isRepo, false);
  assert.equal(info.error, "未找到 git 命令");
});

test("concurrent reads of the same path share one git invocation", async () => {
  const dir = tmpDir("git-dedupe");
  let releases = [];
  const git = fakeGit({
    "rev-parse": () => new Promise((resolve) => { releases.push(() => resolve({ ok: true, stdout: "true\n" })); }),
    status: { ok: true, stdout: "## main\n" },
    log: { ok: true, stdout: `${HASH}\x1fx\x1f2026-10-13T00:00:00Z\n` },
  });
  const read = createGitInfoReader({ run: git.run });
  const a = read(dir);
  const b = read(dir);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(releases.length, 1);
  releases.forEach((fn) => fn());
  const [x, y] = await Promise.all([a, b]);
  assert.deepEqual(x, y);
  assert.equal(git.calls.filter((c) => c.startsWith("rev-parse")).length, 1);
  releases = [];
  const again = read(dir);
  await new Promise((resolve) => setImmediate(resolve));
  releases.forEach((fn) => fn());
  await again;
  assert.equal(git.calls.filter((c) => c.startsWith("rev-parse")).length, 2, "finished reads are not cached");
});

function get(port, urlPath) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: "127.0.0.1", port, path: urlPath, method: "GET", headers: { Host: `127.0.0.1:${port}` } }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        let json = null;
        try { json = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch (_) {}
        resolve({ status: res.statusCode, json });
      });
    });
    req.on("error", reject);
    req.end();
  });
}

test("HTTP GET /api/git returns the info object and 400 for bad paths", async () => {
  const dataDir = tmpDir("git-http");
  const project = path.join(dataDir, "项目 目录");
  fs.mkdirSync(project, { recursive: true });
  const git = fakeGit({
    "rev-parse": { ok: true, stdout: "true\n" },
    status: { ok: true, stdout: "## dev...origin/dev [behind 3]\n" },
    log: { ok: true, stdout: `${HASH}\x1finit\x1f2026-10-13T00:00:00Z\n` },
  });
  const relay = createRelay({
    dataDir,
    noModelCalls: true,
    resolveEngines: () => [{ id: "codex", name: "Codex", found: true, versionText: "test" }],
    git: { run: git.run },
    schedules: { timer: false },
  });
  const server = createAppServer({ relay, publicDir: path.join(__dirname, "..", "public"), port: 0 });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  try {
    const ok = await get(port, `/api/git?path=${encodeURIComponent(project)}`);
    assert.equal(ok.status, 200);
    assert.equal(ok.json.isRepo, true);
    assert.equal(ok.json.branch, "dev");
    assert.equal(ok.json.behind, 3);
    assert.equal(ok.json.ahead, 0);
    assert.equal(ok.json.dirty, false);
    assert.equal(ok.json.changedFiles, 0);
    assert.equal(ok.json.lastCommit.subject, "init");
    assert.equal((await get(port, "/api/git")).status, 400);
    assert.equal((await get(port, "/api/git?path=relative")).status, 400);
    const missing = await get(port, `/api/git?path=${encodeURIComponent(path.join(dataDir, "nope"))}`);
    assert.equal(missing.status, 400);
    assert.ok(missing.json.error);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await relay.close();
  }
});
