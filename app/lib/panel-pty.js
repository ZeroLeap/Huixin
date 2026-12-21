"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const readline = require("node:readline");
const { spawn } = require("node:child_process");

function powershell() {
  return path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}

function canUsePanelPty() {
  return process.platform === "win32" && Number(os.release().split(".")[2]) >= 17763 && fs.existsSync(powershell());
}

function dimensions(cols, rows) {
  if (![cols, rows].every(n => Number.isInteger(n) && n >= 1 && n <= 1000)) {
    throw Object.assign(new Error("终端行列必须为 1 至 1000 的整数"), { statusCode: 400 });
  }
  return cols + "," + rows;
}

// The host supplies an absolute executable and argument vector. The project
// working directory applies to the terminal program only, never the compiler.
async function openPanelPty({ executable, args = [], cwd, env = process.env, cols = 100, rows = 30, onData, onExit }) {
  if (!canUsePanelPty()) throw Object.assign(new Error("当前系统未提供 Windows 伪终端"), { statusCode: 501 });
  if (!path.isAbsolute(executable) || !path.isAbsolute(cwd) || args.some(arg => typeof arg !== "string" || arg.includes("\0"))) {
    throw new Error("本机终端启动参数无效");
  }
  const size = dimensions(cols, rows);
  const script = "$ErrorActionPreference='Stop';try{Add-Type -Path $env:MH_PANEL_PTY_SOURCE;Remove-Item Env:MH_PANEL_PTY_SOURCE;exit ([MhPanelPty]::Run())}catch{exit 125}";
  const child = spawn(powershell(), ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script], {
    windowsHide: true, stdio: "pipe", cwd: __dirname,
    env: { ...env, MH_PANEL_PTY_SOURCE: path.join(__dirname, "panel-pty.cs") },
  });
  const encode = value => Buffer.from(value, "utf8").toString("base64");
  const failure = () => Object.assign(new Error("本机伪终端未能完成操作"), { code: "PTY_UNAVAILABLE", statusCode: 503 });
  let ready, failOpen, closing = false, started = false, closed = false;
  const startup = new Promise((resolve, reject) => { ready = resolve; failOpen = reject; });
  const pending = [];
  const lines = readline.createInterface({ input: child.stderr });
  lines.on("line", line => {
    if (line === "MH_PTY_READY") { started = true; ready(); }
    if (line === "MH_PTY_OK") pending.shift()?.resolve();
  });
  child.stdout.on("data", buffer => onData?.(buffer));
  child.on("error", () => failOpen(failure()));
  child.stdin.on("error", () => {
    failOpen(failure());
    for (const waiter of pending.splice(0)) waiter.reject(failure());
  });
  const done = new Promise(resolve => child.once("close", (code, signal) => {
    closed = true;
    failOpen(failure());
    for (const waiter of pending.splice(0)) waiter.reject(failure());
    if (started) onExit?.({ code, signal });
    resolve();
  }));
  function send(line) {
    if (closing || closed || !child.stdin.writable) return Promise.reject(failure());
    if (pending.length >= 128 || child.stdin.writableLength + line.length > 1024 * 1024) {
      return Promise.reject(Object.assign(new Error("终端正在处理前一次输入，请稍后再试"), { statusCode: 429 }));
    }
    return new Promise((resolve, reject) => {
      pending.push({ resolve, reject });
      child.stdin.write(line + "\n");
    });
  }
  async function close() {
    if (!closing && !closed) {
      closing = true;
      child.stdin.end();
      const fallback = setTimeout(() => child.kill(), 1800);
      fallback.unref();
      done.then(() => clearTimeout(fallback));
    }
    await done;
  }
  const timeout = setTimeout(() => failOpen(failure()), 20000);
  try {
    const header = [size, encode(cwd), encode(executable), ...args.map(encode)];
    child.stdin.write(header.join(" ") + "\n");
    await startup;
  } catch (error) { await close(); throw error; }
  finally { clearTimeout(timeout); }
  return {
    write(input) { return send("I" + encode(input)); },
    resize(width, height) { return send("R" + dimensions(width, height)); },
    close,
  };
}

module.exports = { canUsePanelPty, openPanelPty };
