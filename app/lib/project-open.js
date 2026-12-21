"use strict";
// 用本机程序打开会话项目里的文件或目录（资源管理器、Finder、VS Code、Cursor 和终端）。
// 只接受项目内相对路径（经 workspace-files 的同一套校验：不跟随链接、不碰私密文件）；
// Windows 只用固定候选位置与 PATH 中的启动脚本旁的 exe，macOS 使用固定的系统 open 与应用目录。
const fs = require("node:fs");
const path = require("node:path");
const child = require("node:child_process");
const { resolveProjectEntry } = require("./workspace-files");
const { MAC_OPEN, FINDER, finderArgs, launchMac } = require("./project-reveal");

function fail(statusCode, message) { return Object.assign(new Error(message), { statusCode }); }
const TARGETS = ["explorer", "vscode", "cursor", "terminal"];
const LABELS = { explorer: "资源管理器", vscode: "VS Code", cursor: "Cursor", terminal: "终端" };
const label = (platform, target) => platform === "darwin" && target === "explorer" ? "Finder" : LABELS[target];

function isFile(p) { try { return fs.statSync(p).isFile(); } catch (_) { return false; } }
function pathDirs(env) { return String(env.PATH || env.Path || "").split(path.delimiter).filter((d) => d && path.isAbsolute(d)); }
/** PATH 里的 code.cmd / cursor.cmd 往上找几层，找到同目录系的 exe */
function exeNearCli(env, cli, exe) {
  for (const dir of pathDirs(env)) {
    if (!isFile(path.join(dir, cli))) continue;
    let cur = dir;
    for (let i = 0; i < 4; i++) {
      const hit = path.join(cur, exe);
      if (isFile(hit)) return hit;
      const up = path.dirname(cur); if (up === cur) break; cur = up;
    }
  }
  return null;
}
function discover(env = process.env, platform = process.platform, checkFile = isFile) {
  if (platform === "darwin") {
    if (!checkFile(MAC_OPEN)) return {};
    const bundle = location => checkFile(location + "/Contents/Info.plist") ? location : null;
    return {
      explorer: bundle(FINDER),
      vscode: bundle("/Applications/Visual Studio Code.app"),
      cursor: bundle("/Applications/Cursor.app"),
      terminal: bundle("/System/Applications/Utilities/Terminal.app"),
    };
  }
  if (platform !== "win32") return {};
  const sys = env.SystemRoot || "C:\\Windows", local = env.LOCALAPPDATA || "", pf = env.ProgramFiles || "C:\\Program Files";
  const first = (list) => list.find((p) => p && isFile(p)) || null;
  return {
    explorer: first([path.join(sys, "explorer.exe")]),
    vscode: exeNearCli(env, "code.cmd", "Code.exe") || first([local && path.join(local, "Programs", "Microsoft VS Code", "Code.exe"), path.join(pf, "Microsoft VS Code", "Code.exe")]),
    cursor: exeNearCli(env, "cursor.cmd", "Cursor.exe") || first([local && path.join(local, "Programs", "cursor", "Cursor.exe"), local && path.join(local, "Programs", "Cursor", "Cursor.exe")]),
    terminal: first([local && path.join(local, "Microsoft", "WindowsApps", "wt.exe"), path.join(sys, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")]),
  };
}
let cache = null, cacheAt = 0;
function cachedApps() { if (!cache || Date.now() - cacheAt > 60000) { cache = discover(); cacheAt = Date.now(); } return cache; }

function listOpenTargets(platform = process.platform, found = cachedApps()) {
  return { platform, targets: TARGETS.map((id) => ({ id, label: label(platform, id), available: !!found[id] })) };
}

function launchDetached(exe, args, options) {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  return new Promise((resolve, reject) => {
    let proc;
    try { proc = child.spawn(exe, args, { shell: false, detached: true, stdio: "ignore", windowsHide: false, env, ...options }); }
    catch (_) { reject(fail(502, "程序启动失败")); return; }
    proc.once("error", () => reject(fail(502, "程序启动失败")));
    proc.once("spawn", () => { proc.unref(); resolve(); });
  });
}

async function openProjectPath(root, body, deps = {}) {
  const platform = deps.platform || process.platform;
  const launch = deps.launcher || launchDetached;
  const apps = deps.apps ? () => deps.apps : cachedApps;
  if (platform !== "win32" && platform !== "darwin") throw fail(501, "当前系统不支持用本机程序打开");
  if (!body || typeof body !== "object" || Array.isArray(body)) throw fail(400, "请求格式不正确");
  const extra = Object.keys(body).filter((k) => k !== "path" && k !== "target");
  if (extra.length) throw fail(400, "不认识的参数：" + extra.join("、"));
  const target = body.target;
  if (!TARGETS.includes(target)) throw fail(400, "不支持的打开方式");
  const exe = apps()[target];
  if (!exe) throw fail(404, label(platform, target) + " 未在本机找到");
  const entry = resolveProjectEntry(root, body.path == null ? "" : body.path);
  const dir = entry.kind === "directory" ? entry.path : path.dirname(entry.path);
  if (platform === "darwin") {
    const args = target === "explorer" ? finderArgs(entry.path, entry.kind === "file")
      : ["-a", exe, target === "terminal" ? dir : entry.path];
    await launchMac(args, deps.launcher);
  } else if (target === "explorer") {
    // /select 让资源管理器定位到文件；路径不含引号（Windows 不允许），可以安全地自己加引号
    if (entry.kind === "file") await launch(exe, ['/select,"' + entry.path + '"'], { windowsVerbatimArguments: true });
    else await launch(exe, [entry.path]);
  } else if (target === "vscode" || target === "cursor") {
    // 带上项目目录：已打开这个项目的窗口会被复用，文件在其中打开
    await launch(exe, entry.kind === "file" ? [entry.root, entry.path] : [entry.path]);
  } else if (/wt\.exe$/i.test(exe)) await launch(exe, ["-d", dir]);
  else await launch(exe, ["-NoExit"], { cwd: dir });
  return { ok: true, target, kind: entry.kind, path: entry.rel, launchObserved: true };
}

module.exports = { listOpenTargets, openProjectPath, discover };
