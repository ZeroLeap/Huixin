"use strict";
// Only synthetic files and launch records. Never run a document handler or Explorer.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { openExternalFile } = require("../lib/external-file");
const { resolveProjectEntry } = require("../lib/workspace-files");

function fixture(file = "C:/synthetic/Desktop/三家订阅退款与收款核对.xlsx", project = "D:/project") {
  const body = { project, messageId: "m1", path: file, target: "default" };
  const msg = { id: "m1", role: "agent", project, text: "[打开桌面 Excel 表格](<" + file + ">)" };
  const session = { id: "child", project, messages: [msg] };
  const launches = [], probes = [];
  const options = {
    platform: "win32", driveProbe: async letter => { probes.push(letter); return 3; },
    launcher: async (...args) => { launches.push(args); return { launchObserved: true }; },
  };
  const open = patch => openExternalFile(() => session, { ...body, ...patch }, options);
  return { session, msg, body, launches, probes, options, open };
}

test("external opens reject device names, traversal, private locations and program targets without probing disks", async () => {
  const f = fixture();
  for (const file of ["../file.xlsx", "./file.xlsx", "file.xlsx", "C:local.xlsx", "//host/share/file.xlsx",
    "\\\\?\\C:\\foo.xlsx", "\\\\.\\device.xlsx", "file:///C:/file.xlsx", "https://example.org/file.xlsx",
    "C:/folder/../file.xlsx", "C:\\folder\\.\\file.xlsx", "C:/folder. /file.xlsx", "C:/doc.txt:secret.xlsx",
    "C:/test/NUL.xlsx", "C:/CON /a.xlsx", "C:/LPT1.txt", "C:/file\u202E.txt", "C:/file\0.xlsx", 'C:/bad".txt',
    "C:/.env", "C:/.git/a.xlsx", "C:/dir/.ssh/key.txt", "C:/.mh-local-app/private.txt", "C:/dir/credentials.txt"]) {
    f.msg.text = "[x](<" + file + ">)";
    await assert.rejects(f.open({ path: file, target: "explorer" }), e => [400, 403].includes(e.statusCode), file);
  }
  for (const ext of ["exe", "bat", "js", "ps1", "lnk", "url", "hta", "command", "xlsm"]) {
    const file = "C:/report.xlsx." + ext;
    f.msg.text = "[x](" + file + ")";
    await assert.rejects(f.open({ path: file }), { statusCode: 403 });
  }
  for (const patch of [{ target: "terminal" }, { target: "vscode" }, { args: [] }, { path: null }, { messageId: "" }]) {
    await assert.rejects(f.open(patch), { statusCode: 400 });
  }
  assert.equal(f.probes.length + f.launches.length, 0);
});

test("only the exact reply destination in the current project can request an external open", async () => {
  const f = fixture();
  await assert.rejects(f.open({ messageId: "other" }), { statusCode: 409 });
  await assert.rejects(f.open({ project: "C:/changed" }), { statusCode: 409 });
  await assert.rejects(f.open({ path: "C:/other/三家订阅退款与收款核对.xlsx" }), { statusCode: 403 });
  f.msg.role = "user";
  await assert.rejects(f.open(), { statusCode: 409 });
  f.msg.role = "agent";
  f.msg.text = "[" + f.body.path + "](report.xlsx)";
  await assert.rejects(f.open(), { statusCode: 403 });
  f.msg.text = ":codex-file-citation{path=\"" + f.body.path + ".pdf\"}";
  await assert.rejects(f.open(), { statusCode: 403 });
  f.msg.project = "D:/previous";
  await assert.rejects(f.open(), { statusCode: 409 });
  assert.equal(f.probes.length + f.launches.length, 0);
  const internal = fixture("D:/project/docs/x.xlsx");
  await assert.rejects(internal.open(), { statusCode: 400 });
  assert.equal(internal.probes.length, 0);
});

test("a drive check cannot authorize remote volumes, rebound sessions or changed replies", async () => {
  const f = fixture();
  f.options.driveProbe = async () => 4;
  await assert.rejects(f.open(), { statusCode: 409 });
  f.options.driveProbe = async () => { f.msg.text = "[other](C:/other.xlsx)"; return 3; };
  await assert.rejects(f.open(), { statusCode: 403 });
  f.msg.text = "";
  f.msg.execution = { activity: [{ type: "text", text: "[file](" + encodeURI(f.body.path) + ")" }] };
  f.options.driveProbe = async () => { f.session.project = "D:/rebound"; return 3; };
  await assert.rejects(f.open(), { statusCode: 409 });
  assert.equal(f.launches.length, 0);
});

test("the same Markdown destinations are checked on both sides, including citations in tables", async () => {
  const f = fixture("C:/synthetic/Desktop/收款{核对}100%.xlsx");
  const file = f.body.path;
  const cite = ':codex-file-citation{path="' + file + '" purpose="output"}';
  for (const text of [
    "[incomplete](<" + file + ">", "[" + file + "](https://example.org)",
    "\x60" + cite + "\x60", "~~~\n" + cite + "\n~~~",
    ':codex-file-citation{title="see path=\'' + file + '\'" }',
    ':codex-file-citation{path="' + file + '" path="C:/different.xlsx"}',
  ]) {
    f.msg.text = text;
    await assert.rejects(f.open(), { statusCode: 403 });
  }
  assert.equal(f.probes.length, 0);
  f.options.driveProbe = async letter => { f.probes.push(letter); return 4; };
  const nested = "C:/synthetic/Desktop/收款(12(19)).xlsx";
  for (const [text, path] of [["| 结果 |\n| --- |\n| " + cite + " |", file],
    ["[打开](" + file + ")", file], ["[打开](" + nested + ")", nested],
    ["> - [表格](file:///" + encodeURI(file) + ")", file]]) {
    f.msg.text = text;
    await assert.rejects(f.open({ path }), { statusCode: 409 });
  }
  assert.deepEqual(f.probes, ["C", "C", "C", "C"]);
  assert.equal(f.launches.length, 0);
});

function localFile(t, name) {
  const temp = fs.realpathSync.native(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(temp, "hx-external-"));
  t.after(() => {
    assert.equal(path.dirname(dir), temp);
    assert.match(path.basename(dir), /^hx-external-/);
    fs.rmSync(dir, { recursive: true });
  });
  const project = path.join(dir, "project"), desktop = path.join(dir, "Desktop");
  fs.mkdirSync(project);
  fs.mkdirSync(desktop);
  const file = path.join(desktop, name);
  fs.writeFileSync(file, "synthetic");
  const f = fixture(file.replace(/\\/g, "/"), project);
  if (process.platform !== "win32") f.options.platform = "darwin";
  return { ...f, dir, desktop, file };
}

test("desktop workbook opens via the OS association or is selected without expanding workspace access", async t => {
  const f = localFile(t, "退款 & 毛利 $(1) '明细'.xlsx");
  const win = process.platform === "win32";
  f.msg.text = "[打开桌面 Excel 表格](" + encodeURI(f.body.path) + ")";
  assert.deepEqual(await f.open(), { ok: true, target: "default", launchObserved: true, windowObserved: false });
  f.msg.text = ':codex-file-citation{path="' + f.body.path + '" artifact_kind="workbook" purpose="output"}';
  await f.open({ target: "explorer" });
  assert.equal(f.launches.length, 2);
  const [[exe, args, options], [select, selectArgs, selectOptions]] = f.launches;
  assert.equal(options.shell, false);
  assert.equal(selectOptions.shell, false);
  if (win) {
    assert.match(exe, /\\System32\\WindowsPowerShell\\v1\.0\\powershell.exe$/i);
    assert.deepEqual(args.slice(0, 4), ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command"]);
    assert.equal(args.length, 5);
    assert.ok(!args.join(" ").includes(f.file));
    assert.equal(options.env.MH_OPEN_DOCUMENT, f.file);
    assert.equal(options.windowsHide, true);
    assert.match(select, /\\explorer\.exe$/i);
    assert.deepEqual(selectArgs, ['/select,"' + f.file + '"']);
    assert.equal(selectOptions.windowsVerbatimArguments, true);
  } else {
    assert.equal(exe, "/usr/bin/open");
    assert.deepEqual(args, [f.file]);
    assert.deepEqual(selectArgs, ["-R", f.file]);
  }
  assert.throws(() => resolveProjectEntry(f.session.project, f.body.path), { statusCode: 400 });
  assert.throws(() => resolveProjectEntry(f.session.project, "../Desktop/report.xlsx"), { statusCode: 400 });
});

test("literal percent and Windows paths stay exact, and unobserved launches fail", async t => {
  const f = localFile(t, "明细%20表.xlsx");
  f.msg.text = ':codex-file-citation{purpose="output" path="' + f.file + '"}';
  await f.open({ path: f.file });
  assert.equal(f.launches.length, 1);
  await assert.rejects(f.open({ path: f.file.replace("%20", " ") }), { statusCode: 403 });
  f.options.launcher = async () => ({ launchObserved: false });
  await assert.rejects(f.open({ path: f.file }), { statusCode: 502 });
  await assert.rejects(f.open({ path: f.file, target: "explorer" }), { statusCode: 502 });
});

test("missing files, directories, hard links and parent junctions never reach the OS opener", async t => {
  const f = localFile(t, "report.xlsx");
  const hard = path.join(f.dir, "sibling.xlsx"), alias = path.join(f.dir, "alias");
  fs.linkSync(f.file, hard);
  fs.symlinkSync(f.desktop, alias, process.platform === "win32" ? "junction" : "dir");
  for (const [file, code] of [[path.join(f.desktop, "missing.xlsx"), 404], [f.desktop, 403],
    [path.join(alias, "report.xlsx"), process.platform === "win32" ? 403 : 400], [hard, 403]]) {
    f.msg.text = "\x60" + file + "\x60";
    await assert.rejects(f.open({ path: file, target: "explorer" }), { statusCode: code });
  }
  assert.equal(f.launches.length, 0);
});
