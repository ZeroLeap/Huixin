"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { createTerminalManager } = require("./terminal");
const { catalogEntry } = require("./harnesses");

const limit = 256 * 1024;
const fault = (statusCode, message) => Object.assign(new Error(message), { statusCode });
function resolveAgy() {
  const name = process.platform === "win32" ? "agy.exe" : "agy";
  const dirs = (process.env.PATH || "").split(path.delimiter).filter(p => path.isAbsolute(p) && path.resolve(p) !== process.cwd());
  const candidates = [...catalogEntry("antigravity").knownPaths, ...dirs.map(dir => path.join(dir, name))];
  return candidates.find(p => path.basename(p).toLowerCase() === name && fs.statSync(p, { throwIfNoEntry: false })?.isFile());
}
function size(cols, rows) {
  if (!Number.isInteger(cols) || cols < 10 || cols > 500 || !Number.isInteger(rows) || rows < 4 || rows > 200) throw fault(400, "终端尺寸无效");
  return { cols, rows };
}

function createPanelTerminals(options = {}) {
  const records = new Map();
  let closed = false;

  async function start(rec, session, body) {
    if (!path.isAbsolute(session.project) || !fs.statSync(session.project, { throwIfNoEntry: false })?.isDirectory()) throw fault(409, "会话项目目录不可用");
    const cwd = fs.realpathSync(session.project);
    const pty = options.pty || require("./panel-pty");
    const native = pty.canUsePanelPty();
    let executable, args = [];
    if (rec.profile === "antigravity") {
      if (!native) throw fault(501, "Antigravity CLI 需要本机原生 PTY");
      executable = (options.resolveAgy || resolveAgy)();
      if (!executable) throw fault(409, "未找到 Antigravity CLI 可执行文件");
    } else if (process.platform === "win32") {
      executable = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
      args = native ? ["-NoLogo", "-NoProfile"] : ["-NoLogo", "-NoProfile", "-Command", "-"];
    } else { executable = "/bin/sh"; }
    rec.interactive = native ? "pty" : "line";
    if (native) {
      rec.handle = await pty.openPanelPty({
        executable, args, cwd, ...size(body.cols ?? 100, body.rows ?? 30),
        onData(chunk) {
          const source = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          if (!source.length) return;
          const tail = source.subarray(-limit);
          const offset = (rec.bytes + source.length - tail.length) % limit;
          const firstPart = Math.min(tail.length, limit - offset);
          tail.copy(rec.buffer, offset, 0, firstPart);
          tail.copy(rec.buffer, 0, firstPart);
          rec.bytes += source.length;
        },
        onExit({ code, signal }) { rec.exitStatus = { exitCode: code ?? null, signal: signal || null }; },
      });
      return;
    }
    const manager = createTerminalManager({
      projectRoot: cwd, interactiveInput: true,
      onEvent(event) {
        if (event.type === "terminal_exit") {
          rec.exitStatus = { exitCode: event.exitCode ?? null, signal: event.signal || null };
        }
      },
    });
    const term = manager.create({ command: executable, args, outputByteLimit: limit });
    rec.handle = {
      write: input => manager.write({ ...term, input }),
      output: () => manager.output(term),
      close: () => manager.release(term),
    };
    await manager.waitStarted(term);
  }
  function stop(rec) {
    if (rec.closing) return rec.closing;
    rec.closing = (async () => {
      // A tab can close while its native PTY is starting.
      try { await rec.started; } catch (error) { if (!rec.handle) { records.delete(rec.id); return; } }
      await rec.handle.close();
      records.delete(rec.id);
    })().finally(() => { rec.closing = null; });
    return rec.closing;
  }
  const description = rec => ({ terminalId: rec.id, profile: rec.profile, interactive: rec.interactive, exitStatus: rec.exitStatus });
  async function dispatch(session, method, id, body, validateKeys) {
    if (closed) throw fault(409, "终端宿主已关闭");
    if (!id && method === "GET") {
      return { status: 200, body: { terminals: [...records.values()].filter(r => r.sessionId === session.id && r.handle && !r.closing).map(description) } };
    }
    if (!id && method === "POST") {
      validateKeys(body, ["profile", "cols", "rows"]);
      const profile = body.profile ?? "shell";
      if (!["shell", "antigravity"].includes(profile)) throw fault(400, "终端类型无效");
      size(body.cols ?? 100, body.rows ?? 30);
      if (records.size >= 24 || [...records.values()].filter(r => r.sessionId === session.id).length >= 4) throw fault(429, "请先关闭一个终端");
      const rec = { id: randomUUID(), sessionId: session.id, profile, buffer: Buffer.alloc(limit), bytes: 0, exitStatus: null };
      records.set(rec.id, rec);
      rec.started = start(rec, session, body);
      try {
        await rec.started;
        if (rec.closing || closed) throw fault(409, "终端已关闭");
      } catch (error) { await stop(rec); throw error; }
      return { status: 201, body: description(rec) };
    }
    const rec = records.get(id);
    if (!rec || rec.sessionId !== session.id) throw fault(404, "终端不存在");
    if (method === "DELETE") { await stop(rec); return { status: 200, body: { closed: true } }; }
    if (rec.closing || !rec.handle) throw fault(409, "终端正在启动或关闭");
    if (method === "GET") {
      let body;
      if (rec.handle.output) body = rec.handle.output();
      else {
        const end = rec.bytes % limit;
        const data = rec.bytes <= limit ? rec.buffer.subarray(0, rec.bytes)
          : Buffer.concat([rec.buffer.subarray(end), rec.buffer.subarray(0, end)]);
        body = { output: new TextDecoder().decode(data, { stream: !rec.exitStatus }), bytes: rec.bytes,
          truncated: rec.bytes > limit, exitStatus: rec.exitStatus };
      }
      return { status: 200, body: { ...description(rec), ...body } };
    }
    if (method !== "POST") throw fault(405, "终端操作不支持此请求方法");
    if (rec.exitStatus) throw fault(409, "终端进程已退出");
    if (Object.hasOwn(body, "input")) {
      validateKeys(body, ["input"]);
      if (typeof body.input !== "string" || !body.input.length || Buffer.byteLength(body.input) > 65536) throw fault(400, "终端输入应为 1 至 65536 字节");
      if (rec.writing) throw fault(409, "上一段输入仍在发送");
      rec.writing = true;
      try { await rec.handle.write(body.input); } finally { rec.writing = false; }
    } else {
      validateKeys(body, ["cols", "rows"]);
      size(body.cols, body.rows);
      if (!rec.handle.resize) throw fault(409, "行模式终端不支持调整尺寸");
      await rec.handle.resize(body.cols, body.rows);
    }
    return { status: 200, body: { accepted: true } };
  }
  async function closeRecords(recordsToClose) {
    const results = await Promise.allSettled(recordsToClose.map(stop));
    const failed = results.find(r => r.status === "rejected");
    if (failed) throw failed.reason;
  }
  return {
    dispatch,
    hasTerminals(id) { return [...records.values()].some(r => r.sessionId === id); },
    closeSession(id) { return closeRecords([...records.values()].filter(r => r.sessionId === id)); },
    close() { closed = true; return closeRecords([...records.values()]); },
  };
}
module.exports = { createPanelTerminals };
