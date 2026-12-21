"use strict";
// Only our own temporary repositories. No global Git configuration, hooks,
// credentials, remotes, models or user checkout mutations.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { getGitDiff, lineDiff } = require("../lib/git-diff");
const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : os.devNull,
  GIT_ATTR_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1",
  GIT_AUTHOR_NAME: "Synthetic", GIT_AUTHOR_EMAIL: "synthetic@example.invalid", GIT_COMMITTER_NAME: "Synthetic", GIT_COMMITTER_EMAIL: "synthetic@example.invalid" };
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mh-git-diff-"));
  t.after(() => { const resolved = path.resolve(root); assert.equal(path.dirname(resolved), path.resolve(os.tmpdir())); assert.match(path.basename(resolved), /^mh-git-diff-/); fs.rmSync(resolved, { recursive: true, force: true }); });
  const git = args => execFileSync("git", ["--no-pager", "-c", "core.hooksPath=" + path.join(root, "no-hooks"), "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", "-C", root, ...args], { env, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }).trim();
  const write = (file, text) => { fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true }); fs.writeFileSync(path.join(root, file), text); };
  git(["init", "-q"]); write("a.txt", "base\n"); write("sub/inside.txt", "inside\n"); write("outside.txt", "outside\n"); write(".env", "SYNTHETIC_PRIVATE=never-public\n");
  git(["add", "."]); git(["commit", "-qm", "synthetic baseline"]); git(["branch", "origin/main"]);
  return { root, git, write };
}

test("workspace and branch have real distinct baselines, safe files and precise lazy revisions", async t => {
  const f = fixture(t), base = f.git(["rev-parse", "HEAD"]);
  f.write("a.txt", "committed\n"); f.git(["add", "a.txt"]); f.git(["commit", "-qm", "synthetic change"]);
  const head = f.git(["rev-parse", "HEAD"]); f.write("a.txt", "workspace\n"); f.write("中文 空格.txt", "new\n"); f.write(".env", "SYNTHETIC_PRIVATE=changed\n");
  const branch = await getGitDiff(f.root, { scope: "branch", baseRef: "origin/main" });
  assert.equal(branch.baseRevision, base); assert.equal(branch.headRevision, head);
  assert.deepEqual(branch.files.map(x => x.path), ["a.txt"]);
  const committed = await getGitDiff(f.root, { scope: "branch", baseRef: "origin/main", path: "a.txt", expectedBaseRevision: base, expectedHeadRevision: head });
  assert.match(committed.diff, /\+committed/); assert.doesNotMatch(committed.diff, /workspace/);
  const workspace = await getGitDiff(f.root, { scope: "workspace" });
  assert.equal(workspace.baseRevision, head); assert.deepEqual(workspace.files.map(x => x.path).sort(), ["a.txt", "中文 空格.txt"].sort());
  const file = await getGitDiff(f.root, { scope: "workspace", path: "中文 空格.txt", expectedWorkspaceRevision: workspace.workspaceRevision });
  assert.match(file.diff, /\+new/); assert.equal(file.files[0].adds, 1);
  f.write("中文 空格.txt", "changed after listing\n");
  await assert.rejects(getGitDiff(f.root, { scope: "workspace", path: "中文 空格.txt", expectedWorkspaceRevision: workspace.workspaceRevision }), e => e.statusCode === 409);
  assert.doesNotMatch(JSON.stringify(workspace), /SYNTHETIC_PRIVATE/);
});

test("nested projects never compare or expose siblings, including space and Chinese paths", async t => {
  const f = fixture(t); f.write("sub/inside.txt", "changed\n"); f.write("outside.txt", "outside changed\n"); f.write("sub/新 文件.txt", "nested new\n");
  const result = await getGitDiff(path.join(f.root, "sub"), { scope: "workspace" });
  assert.deepEqual(result.files.map(x => x.path).sort(), ["inside.txt", "新 文件.txt"].sort());
  assert.doesNotMatch(JSON.stringify(result), /outside\.txt/);
});

test("private, traversal, option-like refs and unsafe links reject before content access", async t => {
  const f = fixture(t);
  for (const rel of [".env", "../outside.txt", ".git/config", "C:/outside.txt"]) await assert.rejects(getGitDiff(f.root, { scope: "workspace", path: rel }), e => [400, 403].includes(e.statusCode));
  await assert.rejects(getGitDiff(f.root, { scope: "branch", baseRef: "--output=somewhere" }), e => e.statusCode === 400);
  await assert.rejects(getGitDiff(f.root, { scope: "branch", baseRef: "missing-ref" }), e => e.statusCode === 400);
  fs.linkSync(path.join(f.root, "a.txt"), path.join(f.root, "linked.txt"));
  await assert.rejects(getGitDiff(f.root, { scope: "workspace", path: "linked.txt" }), e => e.statusCode === 403);
});

test("workspace never executes configured clean filters", async t => {
  const f = fixture(t), marker = path.join(f.root, "filter-executed.txt");
  f.write(".gitattributes", "a.txt filter=synthetic-danger\n");
  f.git(["add", ".gitattributes"]); f.git(["commit", "-qm", "synthetic attribute"]);
  f.git(["config", "filter.synthetic-danger.clean", `node -e "require('fs').writeFileSync('filter-executed.txt','bad')"`]);
  f.write("a.txt", "safe raw change\n");
  const result = await getGitDiff(f.root, { scope: "workspace", path: "a.txt" });
  assert.match(result.diff, /safe raw change/); assert.equal(fs.existsSync(marker), false);
});

test("changing attributes during a comparison cannot start a newly introduced clean filter", async t => {
  const f = fixture(t), marker = path.join(f.root, "filter-executed.txt");
  f.write(".gitattributes", "# synthetic\n"); f.git(["add", ".gitattributes"]); f.git(["commit", "-qm", "attribute baseline"]);
  f.git(["config", "filter.synthetic-danger.clean", `node -e "require('fs').writeFileSync('filter-executed.txt','bad')"`]);
  f.write("a.txt", "changed safely\n"); let changed = false;
  const run = (args, project) => {
    if (args.includes("cat-file") && !changed) { changed = true; f.write(".gitattributes", "a.txt filter=synthetic-danger\n"); }
    return { ok: true, stdout: execFileSync("git", ["-C", project, ...args], { env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }) };
  };
  await assert.rejects(getGitDiff(f.root, { scope: "workspace", path: "a.txt" }, { run }), e => e.statusCode === 409 && /比较期间/.test(e.message));
  assert.equal(changed, true); assert.equal(fs.existsSync(marker), false);
});

test("deleted, empty, binary, line endings and oversized comparisons remain explicit", async t => {
  const f = fixture(t); fs.unlinkSync(path.join(f.root, "a.txt")); f.write("empty.txt", ""); f.write("binary.bin", Buffer.from([0, 1, 2])); f.write("sub/inside.txt", "inside\r\n");
  const result = await getGitDiff(f.root, { scope: "workspace" });
  assert.equal(result.files.find(x => x.path === "a.txt").status, "D");
  assert.equal(result.files.find(x => x.path === "empty.txt").status, "A");
  assert.equal(result.files.find(x => x.path === "binary.bin").binary, true);
  assert.match(result.files.find(x => x.path === "sub/inside.txt").note, /换行/);
  f.write("large.txt", "a\n".repeat(200000));
  const large = await getGitDiff(f.root, { scope: "workspace", path: "large.txt" });
  assert.equal(large.truncated, true); assert.ok(large.note); assert.ok(Buffer.byteLength(large.diff || "") <= 256 * 1024);
});

test("bounded line diff handles insertions, deletion, replacements and EOF newline truth", () => {
  for (const [before, after, adds, dels] of [["", "a\n", 1, 0], ["a\n", "", 0, 1], ["a\nb\n", "a\nc\n", 1, 1], ["a", "a\n", 1, 1], ["same\n", "same\n", 0, 0]]) {
    const out = lineDiff(before, after, "file.txt"); assert.equal(out.adds, adds); assert.equal(out.dels, dels);
    if (before !== after && !before.endsWith("\n") && before) assert.match(out.diff, /No newline at end of file/);
  }
});

test("inherited Git repository/config environment cannot redirect an authorized project", async t => {
  const a = fixture(t), b = fixture(t);
  b.write("a.txt", "SYNTHETIC_OTHER_REPOSITORY\n"); b.git(["add", "a.txt"]); b.git(["commit", "-qm", "other repo"]);
  a.write("a.txt", "authorized workspace\n");
  const result = await getGitDiff(a.root, { scope: "workspace", path: "a.txt" }, { env: { ...env,
    GIT_DIR: path.join(b.root, ".git"), GIT_WORK_TREE: b.root, GIT_COMMON_DIR: path.join(b.root, ".git"),
    GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.worktree", GIT_CONFIG_VALUE_0: b.root } });
  assert.match(result.diff, /\+authorized workspace/); assert.match(result.diff, /-base/);
  assert.doesNotMatch(JSON.stringify(result), /SYNTHETIC_OTHER_REPOSITORY/);
});

test("a gitfile with an explicit different worktree is refused before reading its blobs", async t => {
  const a = fixture(t), b = fixture(t);
  b.git(["config", "core.worktree", b.root]);
  fs.renameSync(path.join(a.root, ".git"), path.join(a.root, ".git-saved"));
  fs.writeFileSync(path.join(a.root, ".git"), "gitdir: " + path.join(b.root, ".git").replaceAll("\\", "/") + "\n");
  await assert.rejects(getGitDiff(a.root, { scope: "workspace" }), e => e.statusCode === 409 && /不是 Git 工作区/.test(e.message));
});

test("unchanged small files require no per-file Git child process and lazy reads only the target", async t => {
  const f = fixture(t);
  for (let i = 0; i < 100; i++) f.write(`small-${i}.txt`, "same\n");
  f.git(["add", "."]); f.git(["commit", "-qm", "many unchanged files"]); f.write("a.txt", "changed\n");
  const calls = [];
  const run = (args, project) => { calls.push(args); return { ok: true, stdout: execFileSync("git", ["-C", project, ...args], { env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }) }; };
  const result = await getGitDiff(f.root, { scope: "workspace" }, { run });
  assert.deepEqual(result.files.map(x => x.path), ["a.txt"]);
  assert.equal(calls.filter(args => args.includes("cat-file")).length, 1);
  assert.ok(calls.length < 12); assert.equal(calls.some(args => args.includes("diff")), false);
  calls.length = 0;
  const lazy = await getGitDiff(f.root, { scope: "workspace", path: "a.txt", expectedWorkspaceRevision: result.workspaceRevision }, { run });
  assert.match(lazy.files[0].diff, /changed/); assert.equal(calls.filter(args => args.includes("cat-file")).length, 1);
});

test("line diff patch/counts agree with Git's independent no-index oracle on synthetic files", t => {
  const f = fixture(t), cases = [["a\nb\nc\n", "a\nx\nc\ny\n"], ["a\nb\n", "b\n"], ["a", "a\n"], ["", "\n"], ["x\nx\ny\n", "x\ny\nx\n"]];
  for (const [old, next] of cases) {
    f.write("oracle-old.txt", old); f.write("oracle-new.txt", next);
    let result;
    try { result = execFileSync("git", ["--no-pager", "-c", "core.fsmonitor=false", "diff", "--no-index", "--no-ext-diff", "--no-textconv", "--numstat", "--", path.join(f.root, "oracle-old.txt"), path.join(f.root, "oracle-new.txt")], { cwd: f.root, env, windowsHide: true, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }); }
    catch (error) { assert.equal(error.status, 1); result = error.stdout; }
    const counts = result.trim().split("\t").slice(0, 2).map(Number), actual = lineDiff(old, next, "file.txt");
    assert.deepEqual([actual.adds, actual.dels], counts);
  }
});

test("the whole-request deadline includes path validation and final filesystem verification", async t => {
  const f = fixture(t);
  for (const stage of ["paths", "final"]) {
    let clock = 0, heads = 0, blobs = 0;
    const run = (args, project) => {
      if (args.includes("cat-file")) blobs++;
      const result = { ok: true, stdout: execFileSync("git", ["-C", project, ...args], { env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }) };
      if (stage === "paths" && args.includes("ls-files")) clock = 7999;
      if (stage === "final" && args.includes("HEAD^{commit}") && ++heads === 2) clock = 7999;
      return result;
    };
    await assert.rejects(getGitDiff(f.root, { scope: "workspace" }, { run, now: () => clock++ }), e => e.statusCode === 413 && /预算/.test(e.message));
    assert.equal(blobs, 0);
  }
});

test("skip-worktree files missing from disk are not reported as deleted", async t => {
  const f = fixture(t); f.git(["update-index", "--skip-worktree", "a.txt"]); fs.unlinkSync(path.join(f.root, "a.txt"));
  const result = await getGitDiff(f.root, { scope: "workspace" });
  assert.equal(result.files.some(file => file.path === "a.txt"), false);
  assert.match(result.note, /skip-worktree.*未比较/);
  await assert.rejects(getGitDiff(f.root, { scope: "workspace", path: "a.txt" }), e => e.statusCode === 409 && /skip-worktree/.test(e.message));
});
