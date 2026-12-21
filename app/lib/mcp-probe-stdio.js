"use strict";

const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");

const MAX_FRAME = 1024 * 1024;
const DEADLINE = 15000;
const failure = (statusCode, message) => Object.assign(new Error(message), { statusCode });
const cancelled = () => failure(504, "MCP 本地探测已取消或超时");
const invalid = () => failure(502, "MCP 本地服务返回了无效的 JSON-RPC 消息");
const disconnected = () => failure(502, "MCP 本地服务启动失败或意外断开");

function executable(file) {
  if (typeof file !== "string" || !path.isAbsolute(file) || /[\0\r\n]/.test(file)) return false;
  if (process.platform === "win32" && !/^[A-Za-z]:\\.*\.exe$/i.test(file)) return false;
  return !/\.(cmd|bat|ps1|com|vbs|sh)$/i.test(file) &&
    !/^(?:cmd|powershell|pwsh|wscript|cscript|sh|bash|zsh|dash|npm|npx|pnpm|yarn|bunx)(?:\.exe)?$/i.test(path.basename(file));
}

// A manually confirmed local executable runs as the current user. A fresh
// working directory and reduced environment do not constitute an OS sandbox.
function environment(refs, cwd) {
  const env = Object.create(null);
  for (const [name, value] of Object.entries(refs || {})) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || typeof value !== "string" || /[\0\r\n]/.test(value) ||
        /^(?:HOME|USERPROFILE|APPDATA|LOCALAPPDATA|TMPDIR|TEMP|TMP|SYSTEMROOT|WINDIR|PATH|PATHEXT|COMSPEC|NODE_OPTIONS|NODE_PATH|NODE_V8_COVERAGE|PYTHONPATH|PYTHONHOME|BASH_ENV|ENV|LD_.*|DYLD_.*)$/i.test(name)) {
      throw failure(400, "MCP 本地探测不接受此环境变量");
    }
    env[name] = value;
  }
  if (process.platform === "win32") env.SystemRoot = process.env.SystemRoot;
  // Node can copy its own coverage output directory even with a custom env.
  return Object.assign(env, { HOME: cwd, USERPROFILE: cwd, APPDATA: cwd, LOCALAPPDATA: cwd,
    TMPDIR: cwd, TEMP: cwd, TMP: cwd, NODE_V8_COVERAGE: "" });
}

// Keep at most one incomplete frame. Decode only complete UTF-8 lines, including
// when the transport splits the bytes of a multibyte character across chunks.
function receiver(accept, stop) {
  const buffer = Buffer.allocUnsafe(MAX_FRAME);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let length = 0, total = 0;
  return chunk => {
    total += chunk.length;
    if (total > 2 * MAX_FRAME) return stop(failure(502, "MCP 本地探测输出超过上限"));
    for (let start = 0; start < chunk.length;) {
      const newline = chunk.indexOf(10, start);
      const end = newline === -1 ? chunk.length : newline;
      if (length + end - start > MAX_FRAME) return stop(failure(502, "MCP 本地探测单条消息超过上限"));
      length += chunk.copy(buffer, length, start, end);
      if (newline === -1) break;
      try { accept(JSON.parse(decoder.decode(buffer.subarray(0, length)))); }
      catch { return stop(invalid()); }
      length = 0;
      start = newline + 1;
    }
  };
}

async function communicate(child, signal, run) {
  const failed = Promise.withResolvers();
  let pending, stopped;
  const stop = error => {
    if (stopped) return;
    stopped = error;
    failed.reject(error);
    pending?.reject(error);
  };
  const abort = () => stop(cancelled());
  const disconnect = () => stop(disconnected());
  const accept = data => {
    if (!data || data.jsonrpc !== "2.0") throw invalid();
    if (Object.hasOwn(data, "method")) {
      if (typeof data.method !== "string" || !data.method || Object.hasOwn(data, "id") ||
          "result" in data || "error" in data || ("params" in data && (!data.params || typeof data.params !== "object"))) throw invalid();
      return; // Notifications only. Never service requests from an external process.
    }
    if (!pending || pending.id !== data.id || ("result" in data) === ("error" in data)) throw invalid();
    if ("error" in data && (!Number.isSafeInteger(data.error?.code) || typeof data.error.message !== "string")) throw invalid();
    pending.resolve(data);
    pending = null;
  };
  const exchange = message => {
    if (stopped) throw stopped;
    const notify = message.method === "notifications/initialized";
    if (pending || message.jsonrpc !== "2.0" || (notify ? "id" in message :
        !["initialize", "tools/list"].includes(message.method) ||
        !(Number.isSafeInteger(message.id) || typeof message.id === "string"))) throw invalid();
    const line = JSON.stringify(message) + "\n";
    if (Buffer.byteLength(line) > MAX_FRAME) throw invalid();
    const reply = Promise.withResolvers();
    if (!notify) pending = { ...reply, id: message.id };
    try {
      child.stdin.write(line, error => {
        if (error) { disconnect(); reply.reject(stopped); }
        else if (notify) reply.resolve();
      });
    } catch { disconnect(); reply.reject(stopped); }
    return reply.promise;
  };

  child.on("error", disconnect);
  child.stdin.on("error", disconnect);
  child.stdout.on("error", disconnect);
  child.stdout.on("end", disconnect);
  child.stdout.on("data", receiver(accept, stop));
  signal.addEventListener("abort", abort, { once: true });
  try {
    const result = await Promise.race([failed.promise, Promise.resolve().then(() => run(exchange))]);
    if (stopped) throw stopped;
    return result;
  } finally {
    signal.removeEventListener("abort", abort);
    stopped ||= disconnected();
  }
}

async function closeChild(child, closed) {
  child.stdin?.destroy();
  child.stdout?.destroy();
  // Never look up a PID or match a process name. A failed termination must not
  // block the relay indefinitely, even if a descendant retained a pipe.
  let timer;
  try {
    if (child.pid && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await Promise.race([closed, new Promise((_, reject) => { timer = setTimeout(reject, 1500); })]);
  } catch {
    child.unref();
    throw failure(500, "无法确认 MCP 本地探测进程已退出");
  } finally { clearTimeout(timer); }
}

async function withStdio({ command, args = [], env }, signal, run) {
  const deadline = AbortSignal.timeout(DEADLINE);
  const active = signal ? AbortSignal.any([signal, deadline]) : deadline;
  if (active.aborted) throw cancelled();
  if (!executable(command) || !Array.isArray(args) || args.some(arg => typeof arg !== "string" || arg.includes("\0"))) {
    throw failure(400, "MCP 本地探测需要直接指定本机可执行文件和有效参数");
  }
  let file, temp, cwd, directory;
  try { file = await fs.realpath(command); } catch { throw disconnected(); }
  if (!executable(file)) throw failure(400, "MCP 本地探测不支持此启动程序");
  try {
    temp = await fs.realpath(os.tmpdir());
    cwd = await fs.mkdtemp(path.join(temp, "huixin-probe-"));
    directory = await fs.lstat(cwd, { bigint: true });
  }
  catch { throw failure(500, "无法创建 MCP 本地探测工作目录"); }
  try {
    const options = { cwd, env: environment(env, cwd), stdio: ["pipe", "pipe", "ignore"], shell: false, windowsHide: true };
    if (active.aborted) throw cancelled();
    let child;
    try { child = spawn(file, args, options); } catch { throw disconnected(); }
    const closed = new Promise(resolve => child.once("close", resolve));
    try { return await communicate(child, active, run); }
    finally { await closeChild(child, closed); }
  } finally {
    try {
      const current = await fs.lstat(cwd, { bigint: true });
      if (path.dirname(cwd) !== temp || !current.isDirectory() || current.dev !== directory.dev || current.ino !== directory.ino) {
        throw new Error("replaced");
      }
      await fs.rm(cwd, { recursive: true, force: true, maxRetries: 3 });
    } catch (error) {
      if (error.code !== "ENOENT") throw failure(500, "无法清理 MCP 本地探测工作目录");
    }
  }
}

module.exports = { withStdio };
