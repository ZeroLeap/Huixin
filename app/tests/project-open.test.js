"use strict";
// 用本机程序打开项目文件：只验证校验与参数，launcher 注入，不启动任何程序。
const { test } = require("node:test"), assert = require("node:assert/strict"), fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { openProjectPath, discover, listOpenTargets } = require("../lib/project-open");
const APPS = { explorer: "C:\\Windows\\explorer.exe", vscode: "C:\\VS\\Code.exe", cursor: null, terminal: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" };
function project(t) {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), "mh-project-open-"));
  fs.mkdirSync(path.join(dir, "docs")); fs.writeFileSync(path.join(dir, "docs", "a.md"), "# a"); fs.writeFileSync(path.join(dir, ".env"), "SECRET=1");
  t.after(() => { assert.match(path.basename(dir), /^mh-project-open-/); fs.rmSync(dir, { recursive: true }); });
  return dir;
}
test("open rejects bad input before launching anything", async (t) => {
  const dir = project(t); let launches = 0;
  const deps = { platform: "win32", apps: APPS, launcher: async () => { launches++; } };
  for (const body of [null, [], { target: "cmd", path: "docs/a.md" }, { target: "vscode", path: "docs/a.md", args: "--x" }, { target: "vscode", path: "../x" }, { target: "vscode", path: "C:\\Windows\\win.ini" }])
    await assert.rejects(openProjectPath(dir, body, deps), (e) => e.statusCode === 400);
  await assert.rejects(openProjectPath(dir, { target: "cursor", path: "docs/a.md" }, deps), (e) => e.statusCode === 404);
  await assert.rejects(openProjectPath(dir, { target: "vscode", path: "docs/missing.md" }, deps), (e) => e.statusCode === 404);
  await assert.rejects(openProjectPath(dir, { target: "vscode", path: ".env" }, deps), (e) => e.statusCode === 403);
  await assert.rejects(openProjectPath(dir, { target: "vscode", path: "docs/a.md" }, { ...deps, platform: "linux" }), (e) => e.statusCode === 501);
  assert.equal(launches, 0);
});
test("open passes only the verified real path as separate arguments", async (t) => {
  const dir = project(t); const calls = [];
  const deps = { platform: "win32", apps: APPS, launcher: async (exe, args, options) => { calls.push({ exe, args, options }); } };
  const real = fs.realpathSync(path.join(dir, "docs", "a.md"));
  const r = await openProjectPath(dir, { target: "vscode", path: "docs/a.md" }, deps);
  assert.equal(r.path, "docs/a.md"); assert.equal(r.kind, "file");
  assert.equal(calls[0].exe, APPS.vscode); assert.deepEqual(calls[0].args, [fs.realpathSync(dir), real]);
  await openProjectPath(dir, { target: "explorer", path: "docs/a.md" }, deps);
  assert.deepEqual(calls[1].args, ['/select,"' + real + '"']); assert.equal(calls[1].options.windowsVerbatimArguments, true);
  await openProjectPath(dir, { target: "terminal", path: "docs" }, deps);
  assert.deepEqual(calls[2].args, ["-NoExit"]); assert.equal(calls[2].options.cwd, fs.realpathSync(path.join(dir, "docs")));
});

test("macOS detects only fixed application locations, independent of PATH", () => {
  const apps = discover({ PATH: "/untrusted" }, "darwin", p => !p.includes("Cursor.app"));
  const { targets } = listOpenTargets("darwin", apps);
  assert.equal(targets.find(t => t.id === "explorer").label, "Finder");
  assert.equal(targets.find(t => t.id === "cursor").available, false);
  assert.equal(apps.vscode, "/Applications/Visual Studio Code.app");
  assert.equal(apps.terminal, "/System/Applications/Utilities/Terminal.app");
  assert.deepEqual(discover({}, "darwin", p => p !== "/usr/bin/open"), {});
});
test("macOS launches only an explicit app or reveals the verified file without executing it", async t => {
  const root = project(t), calls = [];
  const deps = { platform: "darwin", apps: discover({}, "darwin", () => true),
    launcher: async (exe, args, opts) => { assert.equal(exe, "/usr/bin/open"); assert.equal(opts.shell, false); calls.push(args); return { launchObserved: true }; } };
  const rel = "docs/-n $(echo a); hi.command";
  fs.writeFileSync(path.join(root, rel), "synthetic");
  fs.mkdirSync(path.join(root, "Sample.app"));
  const file = fs.realpathSync.native(path.join(root, rel));
  for (const target of ["explorer", "vscode", "cursor", "terminal"]) await openProjectPath(root, { target, path: rel }, deps);
  await openProjectPath(root, { target: "explorer" }, deps);
  await openProjectPath(root, { target: "explorer", path: "Sample.app" }, deps);
  assert.deepEqual(calls, [
    ["-R", file], ["-a", "/Applications/Visual Studio Code.app", file], ["-a", "/Applications/Cursor.app", file],
    ["-a", "/System/Applications/Utilities/Terminal.app", path.dirname(file)],
    ["-a", "/System/Library/CoreServices/Finder.app", root], ["-R", path.join(root, "Sample.app")],
  ]);
  for (const [body, statusCode] of [[{ target: "explorer", path: "../x" }, 400], [{ target: "vscode", path: ".env" }, 403],
    [{ target: "cursor", args: ["--args"] }, 400], [{ target: "-b" }, 400], [{ target: "terminal", path: "/bin" }, 400]]) {
    await assert.rejects(openProjectPath(root, body, deps), { statusCode });
  }
  assert.equal(calls.length, 6);
});
