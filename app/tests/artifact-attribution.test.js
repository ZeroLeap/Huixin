"use strict";

// Real isolated filesystem/Git regressions. No model, native agent, auth or
// network. All project contents below are synthetic, under our own temp root.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const os = require("os");
const { execFileSync } = require("child_process");
const { createArtifactService, snapshotProject, diffSnapshots } = require("../lib/artifacts");

function fixture(t, options = {}) {
  const tempRoot = path.resolve(os.tmpdir());
  const root = fs.mkdtempSync(path.join(tempRoot, "mh-artifact-attribution-"));
  const project = path.join(root, "project");
  const dataDir = options.dataInsideProject ? path.join(project, "collector-data") : path.join(root, "data");
  fs.mkdirSync(project); fs.mkdirSync(dataDir);
  const state = { artifacts: {}, settings: { executionMode: "project" } };
  const session = { id: "synthetic-session", project, executionMode: "project" };
  const message = { id: "synthetic-message", taskId: "synthetic-task" };
  const extra = { executionMode: "project", taskId: message.taskId };
  const service = createArtifactService({ store: { dataDir, state, save() {} } }, { timer: false, ...options });
  t.after(async () => {
    await service.close();
    assert.equal(path.dirname(root), tempRoot);
    assert.ok(path.basename(root).startsWith("mh-artifact-attribution-"));
    fs.rmSync(root, { recursive: true, force: true });
  });
  const write = (rel, text) => { const target = path.join(project, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, text); };
  const git = args => execFileSync("git", ["-C", project, "-c", "core.hooksPath=.git/no-hooks",
    "-c", "commit.gpgSign=false", "-c", "user.name=Synthetic MH Test", "-c", "user.email=synthetic@example.invalid", ...args],
  { windowsHide: true, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
    GIT_CONFIG_SYSTEM: process.platform === "win32" ? "NUL" : "/dev/null", GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" } });
  function dirtyGit() {
    git(["init", "--quiet"]);
    write("tracked.txt", "committed baseline\n");
    write("delete-during-turn.txt", "delete baseline\n");
    git(["add", "--", "tracked.txt", "delete-during-turn.txt"]);
    git(["commit", "--quiet", "-m", "synthetic baseline"]);
    write("tracked.txt", "preexisting dirty state\n");
    write("untracked-before.txt", "preexisting untracked\n");
    const status = git(["status", "--porcelain=v1", "--untracked-files=all"]);
    fs.writeFileSync(path.join(root, "synthetic-git-status-before.txt"), status);
    assert.match(status, / M tracked.txt/); assert.match(status, /\?\? untracked-before.txt/);
  }
  return { root, project, state, session, message, extra, service, write, git, dirtyGit };
}

test("reserved MH application data and browser profile changes never enter task snapshots or blobs", async t => {
  const f = fixture(t, { maxFiles: 1 });
  f.write("source.txt", "unchanged synthetic project source\n");
  f.write(".mh-local-app/data/state.json", "SYNTHETIC_PRIVATE_STATE_BEFORE");
  f.write(".mh-local-app/data/credentials/fake-key.bin", "SYNTHETIC_PRIVATE_CREDENTIAL_BEFORE");
  f.write(".mh-local-app/browser-profile/Default/Preferences", "SYNTHETIC_PRIVATE_PROFILE_BEFORE");
  let privateReads = 0;
  const originalOpen = fs.openSync;
  const privateRoot = path.join(f.project, ".mh-local-app") + path.sep;
  t.mock.method(fs, "openSync", function (name, flags, ...args) {
    if (path.resolve(String(name)).startsWith(privateRoot) && (flags === "r"
      || (typeof flags === "number" && (flags & 3) === fs.constants.O_RDONLY))) privateReads++;
    return originalOpen.call(this, name, flags, ...args);
  });
  const before = await f.service.beforeTurn(f.session, f.message, f.extra);
  assert.equal(before.baseline.truncated, false, "private app files must not exhaust the project scan limit");
  assert.deepEqual(Object.keys(before.baseline.files), ["source.txt"]);
  f.write(".mh-local-app/data/state.json", "SYNTHETIC_PRIVATE_STATE_AFTER");
  f.write(".mh-local-app/data/credentials/fake-key.bin", "SYNTHETIC_PRIVATE_CREDENTIAL_AFTER");
  f.write(".mh-local-app/browser-profile/Default/Preferences", "SYNTHETIC_PRIVATE_PROFILE_AFTER");
  const result = await f.service.afterTurn(f.session, f.message, f.extra, before);
  assert.equal(result.truncated, false);
  assert.deepEqual(result.artifacts, []);
  assert.deepEqual(f.state.artifacts, {});
  const blobRoot = path.join(f.root, "data/artifacts/blobs");
  const stored = fs.readdirSync(blobRoot).flatMap(prefix => fs.readdirSync(path.join(blobRoot, prefix))
    .map(name => fs.readFileSync(path.join(blobRoot, prefix, name), "utf8")));
  assert.deepEqual(stored, ["unchanged synthetic project source\n"]);
  assert.equal(stored.some(bytes => bytes.includes("SYNTHETIC_PRIVATE_")), false);
  assert.equal(privateReads, 0, "collector must not open synthetic private runtime contents for reading");
});

test("selecting the reserved MH runtime data itself as a project remains unobservable", t => {
  const f = fixture(t);
  f.write(".mh-local-app/browser-profile/private.txt", "SYNTHETIC_PRIVATE_DIRECT_ROOT");
  const root = path.join(f.project, ".mh-local-app/browser-profile");
  const snapshot = snapshotProject(root);
  assert.equal(snapshot.truncated, true);
  assert.equal(snapshot.truncationReason, "application-data-project");
  assert.deepEqual(Object.keys(snapshot.files), []);
});

test("the collector's configured data directory inside a project remains excluded", async t => {
  const f = fixture(t, { dataInsideProject: true, maxFiles: 1 });
  f.write("source.txt", "unchanged synthetic source\n");
  f.write("collector-data/private-state.json", "SYNTHETIC_COLLECTOR_PRIVATE_STATE");
  const before = await f.service.beforeTurn(f.session, f.message, f.extra);
  assert.equal(before.baseline.truncated, false);
  assert.deepEqual(Object.keys(before.baseline.files), ["source.txt"]);
  f.write("collector-data/private-state.json", "SYNTHETIC_COLLECTOR_PRIVATE_STATE_CHANGED");
  const result = await f.service.afterTurn(f.session, f.message, f.extra, before);
  assert.deepEqual(result.artifacts, []);
});

test("real synthetic dirty Git workspace: no-op turn attributes no prior dirty or untracked files", async t => {
  const f = fixture(t); f.dirtyGit();
  const before = await f.service.beforeTurn(f.session, f.message, f.extra);
  const result = await f.service.afterTurn(f.session, f.message, f.extra, before);
  assert.equal(result.error, null);
  assert.deepEqual(result.artifacts, []);
});

test("a file changed and restored during the turn has no net artifact diff", async t => {
  const f = fixture(t); f.write("existing.txt", "synthetic original\n");
  const before = await f.service.beforeTurn(f.session, f.message, f.extra);
  f.write("existing.txt", "synthetic temporary content\n");
  f.write("existing.txt", "synthetic original\n");
  const result = await f.service.afterTurn(f.session, f.message, f.extra, before);
  assert.equal(result.error, null);
  assert.deepEqual(result.artifacts, []);
  assert.equal(f.message.artifactCapture.baselineStatus, "complete");
});

test("missing turn baseline never converts an existing dirty workspace into additions", async t => {
  const f = fixture(t); f.dirtyGit();
  const result = await f.service.afterTurn(f.session, f.message, f.extra, null);
  assert.deepEqual(result.artifacts, []);
  assert.deepEqual(f.message.artifactCapture.ids, []);
  assert.match(result.error, /基线/);
  assert.equal(f.message.artifactCapture.baselineStatus, "missing");
  assert.deepEqual(f.state.artifacts, {});
});

test("failed baseline preserves the failure and never fabricates a whole-project diff", async t => {
  const f = fixture(t); f.write("existing.txt", "existing synthetic file\n");
  const result = await f.service.afterTurn(f.session, f.message, f.extra,
    { mode: "project", project: f.project, baseline: null, error: "synthetic baseline failure" });
  assert.deepEqual(result.artifacts, []);
  assert.match(result.error, /synthetic baseline failure/);
});

test("partial before scan does not attribute previously unobserved existing files as added", async t => {
  const f = fixture(t); f.write("a.txt", "existing a\n"); f.write("b.txt", "existing b\n");
  const before = await f.service.beforeTurn(f.session, f.message, f.extra);
  before.baseline = snapshotProject(f.project, { maxFiles: 1 });
  assert.equal(before.baseline.truncated, true);
  const result = await f.service.afterTurn(f.session, f.message, f.extra, before);
  assert.deepEqual(result.artifacts, []);
  assert.equal(result.truncated, true);
  assert.equal(f.message.artifactCapture.baselineStatus, "partial");
});

test("partial after scan never reports unobserved surviving files as deleted", t => {
  const f = fixture(t); f.write("a.txt", "existing a\n"); f.write("b.txt", "existing b\n");
  const before = snapshotProject(f.project);
  const after = snapshotProject(f.project, { maxFiles: 1 });
  assert.equal(after.truncated, true);
  assert.deepEqual(diffSnapshots(before, after).removed, []);
});

test("real synthetic Git changes compare against turn start rather than repository HEAD", async t => {
  const f = fixture(t); f.dirtyGit();
  const before = await f.service.beforeTurn(f.session, f.message, f.extra);
  f.write("tracked.txt", "turn's actual replacement\n");
  f.write("created-in-turn.txt", "turn's new file\n");
  fs.unlinkSync(path.join(f.project, "delete-during-turn.txt"));
  const result = await f.service.afterTurn(f.session, f.message, f.extra, before);
  assert.equal(result.error, null);
  assert.deepEqual(result.artifacts.map(item => [item.relPath, item.action]).sort(), [
    ["created-in-turn.txt", "added"], ["delete-during-turn.txt", "deleted"], ["tracked.txt", "modified"],
  ]);
  const changed = result.artifacts.find(item => item.relPath === "tracked.txt");
  assert.match(changed.diff, /-preexisting dirty state/);
  assert.doesNotMatch(changed.diff, /committed baseline/);
  assert.equal(result.artifacts.some(item => item.relPath === "untracked-before.txt"), false);
});

test("baseline belonging to another project is unavailable for this turn", async t => {
  const f = fixture(t); f.write("existing.txt", "existing synthetic\n");
  const before = await f.service.beforeTurn(f.session, f.message, f.extra);
  before.baseline.root = path.join(f.root, "another-synthetic-project");
  const result = await f.service.afterTurn(f.session, f.message, f.extra, before);
  assert.deepEqual(result.artifacts, []);
  assert.equal(f.message.artifactCapture.baselineStatus, "mismatched");
  assert.match(result.error, /基线/);
});

test("missing before text does not invent additions or zero deletions for a modified file", async t => {
  const f = fixture(t, { maxBaselineText: 2 }); f.write("existing.txt", "old synthetic lines\nold second line\n");
  const before = await f.service.beforeTurn(f.session, f.message, f.extra);
  assert.equal(before.baseline.files["existing.txt"].content, null);
  f.write("existing.txt", "new synthetic lines\n");
  const result = await f.service.afterTurn(f.session, f.message, f.extra, before);
  assert.equal(result.artifacts.length, 1);
  assert.equal(result.artifacts[0].action, "modified");
  assert.equal(result.artifacts[0].diff, null);
  assert.match(result.artifacts[0].note, /轮前文本/);
});
