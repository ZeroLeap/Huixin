"use strict";
const fs = require("node:fs/promises");
const path = require("node:path");
const child = require("node:child_process");
function fail(statusCode, message) { return Object.assign(new Error(message), { statusCode }); }
function localPath(value) { return typeof value === "string" && /^[a-z]:[\\/]/i.test(value) && !/[\0\r\n]/.test(value) && !value.slice(2).includes(":"); }
function fixedDriveType(letter) {
  if (!/^[a-z]$/i.test(letter)) return Promise.reject(fail(400, "盘符无效"));
  const systemRoot = process.env.SystemRoot || "C:\\Windows";
  const executable = path.win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const command = "if ($env:MH_REVEAL_DRIVE -notmatch '^[A-Za-z]$') { exit 1 }; try { [Console]::Out.WriteLine([int]([System.IO.DriveInfo]::new(($env:MH_REVEAL_DRIVE + ':\\')).DriveType)) } catch { exit 1 }";
  return new Promise((resolve, reject) => child.execFile(executable, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", command],
    { shell: false, windowsHide: true, timeout: 3000, maxBuffer: 1024, env: { SystemRoot: systemRoot, windir: systemRoot, MH_REVEAL_DRIVE: letter } },
    (error, stdout) => { if (error || !/^[0-6]\s*$/.test(String(stdout))) reject(fail(409, "无法核实本机固定磁盘")); else resolve(Number(String(stdout).trim())); }));
}

const MAC_OPEN = "/usr/bin/open";
const FINDER = "/System/Library/CoreServices/Finder.app";
// Never let Launch Services choose a handler for a file or execute a .app bundle.
function finderArgs(absolute, isFile = false) {
  return isFile || /\.app$/i.test(absolute) ? ["-R", absolute] : ["-a", FINDER, absolute];
}

async function launchMac(args, launcher) {
  const options = { shell: false, timeout: 10000, maxBuffer: 8192 };
  if (launcher) {
    const observed = await launcher(MAC_OPEN, args, options);
    if (observed?.launchObserved !== true) throw fail(502, "未确认程序启动");
    return;
  }
  await new Promise((resolve, reject) => {
    // A successful spawn alone does not mean Launch Services accepted the request.
    child.execFile(MAC_OPEN, args, options, error => {
      if (error) reject(fail(502, "macOS 未能打开指定项目或文件"));
      else resolve();
    });
  });
}

async function verifiedMacDirectory(value, options) {
  if (typeof value !== "string" || !/^\/[^/]/.test(value) || /[\\\x00-\x1f\x7f]/.test(value)
    || value.split("/").some(part => part === "." || part === "..")) throw fail(400, "项目须为本机绝对目录");
  const resolved = path.posix.resolve(value);
  if (/^\/(?:Volumes|Network|net|home|dev|System\/Volumes)(?:\/|$)/i.test(resolved)) throw fail(409, "仅支持本机启动磁盘上的项目");
  // macOS separates the sealed system and writable Data volumes. Only those
  // devices are trusted, never a mounted share or an unverified external disk.
  const disk = options.filesystem || fs;
  const devices = new Set();
  for (const base of ["/", "/System/Volumes/Data"]) {
    const stat = await disk.lstat(base).catch(() => null);
    if (stat?.isDirectory() && !stat.isSymbolicLink() && stat.dev) devices.add(stat.dev);
  }
  if (!devices.size) throw fail(409, "无法核实本机启动磁盘");
  let current = "/", last;
  for (const part of resolved.slice(1).split("/")) {
    current = path.posix.join(current, part);
    last = await disk.lstat(current).catch(() => { throw fail(404, "项目目录不可用"); });
    if (last.isSymbolicLink() || !last.isDirectory()) throw fail(400, "项目必须是无符号链接的目录");
    if (!devices.has(last.dev)) throw fail(409, "仅支持本机启动磁盘上的项目");
  }
  const real = await disk.realpath(resolved).catch(() => { throw fail(404, "项目目录不可用"); });
  if (real.normalize("NFC") !== resolved.normalize("NFC")) throw fail(409, "项目目录已变化");
  const check = await disk.lstat(real).catch(() => null);
  if (!check?.isDirectory() || check.isSymbolicLink() || check.dev !== last.dev || !last.ino || check.ino !== last.ino) throw fail(409, "项目目录已变化");
  return real;
}

async function revealMacDirectory(value, options) {
  const real = await verifiedMacDirectory(value, options);
  await launchMac(finderArgs(real), options.launcher);
  return { launchObserved: true, windowObserved: false, path: real };
}

async function revealProject(project, options = {}) {
  const platform = options.platform || process.platform;
  if (platform === "darwin") return revealMacDirectory(project?.path, options);
  if (platform !== "win32") throw fail(501, "当前系统不支持资源管理器打开");
  if (!project || !localPath(project.path)) throw fail(400, "项目须为本机盘符目录");
  const resolved = path.win32.resolve(project.path), root = path.win32.parse(resolved).root;
  if (await (options.driveProbe || fixedDriveType)(root[0]) !== 3) throw fail(409, "仅支持已核实的本机固定磁盘，网络或未知磁盘不打开");
  let current = root;
  // Reject junctions before realpath follows them, including remote aliases.
  for (const part of resolved.slice(root.length).split(/[\\/]/).filter(Boolean)) {
    current = path.win32.join(current, part);
    const stat = await fs.lstat(current).catch(() => { throw fail(404, "项目目录不可用"); });
    if (stat.isSymbolicLink()) throw fail(400, "不通过链接打开项目目录");
  }
  const real = await fs.realpath(resolved).catch(() => { throw fail(404, "项目目录不可用"); });
  if (!localPath(real) || !(await fs.stat(real)).isDirectory()) throw fail(400, "项目不是本机目录");
  await launchExplorer(real, options);
  return { launchObserved: true, windowObserved: false, path: real };
}

async function launchExplorer(real, options, selectFile = false) {
  if (!localPath(real) || real.includes('"')) throw fail(400, "本机路径无效");
  const executable = path.win32.join(process.env.SystemRoot || "C:\\Windows", "explorer.exe");
  const args = selectFile ? ['/select,"' + real + '"'] : [real];
  const spawnOptions = { shell: false, windowsHide: true, stdio: "ignore" };
  if (selectFile) spawnOptions.windowsVerbatimArguments = true;
  if (options.launcher) {
    const observed = await options.launcher(executable, args, spawnOptions);
    if (!observed || observed.launchObserved !== true) throw fail(502, "未观察到资源管理器启动");
  } else await new Promise((resolve, reject) => {
    const proc = child.spawn(executable, args, spawnOptions);
    proc.once("error", () => reject(fail(502, "资源管理器启动失败")));
    proc.once("spawn", () => { proc.unref(); resolve(); });
  });
}
module.exports = { revealProject, localPath, fixedDriveType, launchExplorer, MAC_OPEN, FINDER, finderArgs, launchMac, verifiedMacDirectory };
