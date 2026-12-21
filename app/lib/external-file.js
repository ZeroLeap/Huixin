"use strict";

// One explicit message reference, one OS action. No reads of file contents,
// workspace grants, editor/terminal targets, or persistent registration.
const fs = require("node:fs");
const path = require("node:path");
const { execFile } = require("node:child_process");
const { relativeProjectPath, resolveProjectEntry } = require("./workspace-files");
const { fixedDriveType, launchExplorer, verifiedMacDirectory, launchMac } = require("./project-reveal");
const { referencesFile, canOpenExternalDocument } = require("../../v05/js/markdown");

function fail(statusCode, message) { return Object.assign(new Error(message), { statusCode }); }

function checkReference(session, body, verifiedText) {
  if (!session.project || session.project !== body.project) throw fail(409, "文件所属项目已变化，请从原消息重新打开");
  const msg = session.messages?.find(m => m.id === body.messageId && m.role === "agent");
  if (!msg || (msg.project && msg.project !== body.project) || (msg.nativeRun?.project && msg.nativeRun.project !== body.project)) {
    throw fail(409, "原消息或所属项目已变化，请重新打开会话");
  }
  // Recheck the live message after the drive probe. An unchanged source string
  // needs parsing only once, and is never cached beyond this request.
  const ex = msg.execution;
  const matches = text => typeof text === "string" && (text === verifiedText || referencesFile(text, body.path));
  const source = [msg.text, msg.finalText, ex?.finalText].find(matches)
    || (Array.isArray(ex?.activity) && ex.activity.find(item => item?.type === "text" && matches(item.text))?.text);
  if (!source) throw fail(403, "无法从原消息核实文件路径，请查看最新回复");
  return source;
}

// Pass the verified path as data, never as PowerShell source or command-line switches.
const OPEN_DOCUMENT = [
  "$ErrorActionPreference = 'Stop'",
  "$file = [IO.FileInfo]::new($env:MH_OPEN_DOCUMENT)",
  "if (!$file.Exists -or ($file.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'missing or linked' }",
  "for ($dir = $file.Directory; $dir; $dir = $dir.Parent) { if ($dir.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'link' } }",
  "$start = [Diagnostics.ProcessStartInfo]::new()",
  "$start.FileName = $file.FullName",
  "$start.UseShellExecute = $true",
  "$start.Verb = 'open'",
  "[void][Diagnostics.Process]::Start($start)",
].join("; ");

async function openWindowsDocument(file, launcher) {
  const system = process.env.SystemRoot || "C:\\Windows";
  const exe = path.win32.join(system, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const args = ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", OPEN_DOCUMENT];
  const env = { SystemRoot: system, windir: system, MH_OPEN_DOCUMENT: file };
  // Carry only system paths needed by the desktop app, never model provider credentials.
  for (const key of ["SystemDrive", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP", "ProgramData", "ProgramFiles", "ProgramFiles(x86)", "CommonProgramFiles", "CommonProgramFiles(x86)"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  const options = { cwd: system, shell: false, windowsHide: true, timeout: 15000, maxBuffer: 8192, env };
  const error = () => fail(502, "系统未能打开文件，请检查默认应用或选择“显示位置”");
  if (launcher) {
    if ((await launcher(exe, args, options))?.launchObserved !== true) throw error();
    return;
  }
  await new Promise((resolve, reject) => execFile(exe, args, options, err => err ? reject(error()) : resolve()));
}

async function openExternalFile(currentSession, body, options = {}) {
  const platform = options.platform || process.platform;
  if (!["win32", "darwin"].includes(platform)) throw fail(501, "当前系统不支持打开项目外文件");
  if (!body || typeof body !== "object" || Array.isArray(body) ||
      Object.keys(body).some(key => !["project", "messageId", "path", "target"].includes(key)) ||
      typeof body.project !== "string" || typeof body.messageId !== "string" || !body.messageId ||
      !["default", "explorer"].includes(body.target)) throw fail(400, "文件打开请求无效");
  const { path: file, project, target } = body;
  const win = platform === "win32", paths = win ? path.win32 : path.posix;
  if (typeof file !== "string" || /[\x00-\x1f\x7f<>"|?*\u202a-\u202e\u2066-\u2069]/.test(file) ||
      !(win ? /^[a-z]:[\\/]/i : /^\/[^/]/).test(file)) throw fail(400, "请使用本机文件的完整路径");
  const root = paths.parse(file).root;
  // Check raw segments before normalization can erase traversal or device syntax.
  const rel = relativeProjectPath(win ? file.slice(root.length).replace(/\\/g, "/") : file.slice(1));
  if (win && /(?:^|\/)(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³]) *(?:[./]|$)/i.test(rel)) throw fail(400, "不支持设备路径");
  if (target === "default" && !canOpenExternalDocument(file)) throw fail(403, "这种文件仅支持在文件夹中显示");
  const verifiedText = checkReference(currentSession(), body);
  const fromProject = paths.relative(project, file);
  if (!paths.isAbsolute(fromProject) && fromProject !== ".." && !fromProject.startsWith(".." + paths.sep)) {
    throw fail(400, "请从项目文件面板打开项目内文件");
  }
  if (win) {
    if (await (options.driveProbe || fixedDriveType)(root[0]) !== 3) throw fail(409, "仅支持本机固定磁盘上的文件");
  } else {
    await verifiedMacDirectory(paths.dirname(file), options);
  }
  // Project reassociation or deletion can race the asynchronous disk check.
  checkReference(currentSession(), body, verifiedText);
  const entry = resolveProjectEntry(root, rel);
  const expected = paths.normalize(file);
  if (entry.kind !== "file" || (win ? entry.path.toLowerCase() !== expected.toLowerCase() : entry.path.normalize("NFC") !== expected.normalize("NFC"))) {
    throw fail(403, "只能打开路径已核实的本机普通文件");
  }
  const stat = fs.lstatSync(entry.path, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.nlink !== 1 || (!win && target === "default" && (stat.mode & 0o111))) {
    throw fail(403, "无法核实文件，或文件是链接或可执行文件");
  }
  if (!win) await launchMac(target === "default" ? [entry.path] : ["-R", entry.path], options.launcher);
  else if (target === "explorer") await launchExplorer(entry.path, options, true);
  else await openWindowsDocument(entry.path, options.launcher);
  return { ok: true, target, launchObserved: true, windowObserved: false };
}

module.exports = { openExternalFile };
