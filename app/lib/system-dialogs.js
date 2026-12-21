"use strict";

// 本机文件夹选择：Windows 10/11 的 IFileOpenDialog（可选文件夹），
// 不要用老式 FolderBrowserDialog 树。对话框父窗口用前台窗口，避免落到 Edge --app 后面。

const { spawn: defaultSpawn } = require("child_process");
const path = require("path");

const PICKER_SCRIPT = path.join(__dirname, "folder-picker.ps1");

function powershellExecutable(env = process.env) {
  const systemRoot = (env && (env.SystemRoot || env.WINDIR)) || "C:\\Windows";
  return path.win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}

function browseFolder(options = {}) {
  const platform = options.platform || process.platform;
  const spawnFn = options.spawn || defaultSpawn;
  const scriptPath = options.scriptPath || PICKER_SCRIPT;
  return new Promise((resolve) => {
    if (platform !== "win32") {
      resolve({ path: null, error: "仅 Windows 支持原生文件夹选择" });
      return;
    }
    let settled = false;
    const done = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    const proc = spawnFn(powershellExecutable(options.env || process.env), [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-WindowStyle", "Hidden",
      "-STA",
      "-ExecutionPolicy", "Bypass",
      "-File",
      scriptPath,
    ], {
      windowsHide: true,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    if (proc.stdout) proc.stdout.on("data", (b) => { out += b.toString("utf8"); });
    if (proc.stderr) proc.stderr.on("data", (b) => { err += b.toString("utf8"); });
    proc.on("error", (e) => done({ path: null, error: String(e && e.message || e) }));
    proc.on("exit", (code) => {
      const picked = String(out || "").replace(/^\uFEFF/, "").trim();
      if (picked) {
        done({ path: picked, error: null });
        return;
      }
      const detail = String(err || "").trim();
      if (code && Number(code) !== 0) {
        done({ path: null, error: detail || ("选择文件夹失败 (" + code + ")") });
        return;
      }
      done({ path: null, error: null });
    });
  });
}

module.exports = { browseFolder, powershellExecutable };
