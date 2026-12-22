"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { execFile } = require("node:child_process");
const { isDeepStrictEqual } = require("node:util");
const { createVoiceInstaller, MODEL_FILES } = require("./voice-install");
const { spawnSherpa } = require("./voice-sherpa-worker");
const { voiceError, publicVoiceError } = require("./voice-errors");

// sha256 of members of the pinned v2.0.4 win-x64-shared-MT-Release-no-tts
// archive. Also check offline imports before ever loading a native library.
const exe = "sherpa-onnx-online-websocket-server.exe";
const hashes = {
  [exe]: "41e02b8aa2fa271c8442dc38a31b0ecd436c290c842069ef35b00b43e94d58ff",
  "onnxruntime.dll": "7f66f939a881baf4f46a2216496798edf4a1429878b646d12674aa62f27d8a25",
  "onnxruntime_providers_shared.dll": "551d0e1fe4c227d8542314ba718d52f4379e0c7bfe729a37c59833a884e27b4d",
  "sherpa-onnx-c-api.dll": "7040c4df0b2ef8aceed05e63e5ed97fc23377122b84a6b86798695f879dac57e",
};
const missing = () => voiceError(409, "VOICE_LOCAL_NOT_INSTALLED", "请先安装离线语音插件或检查自定义文件路径");
const stopped = () => voiceError(409, "VOICE_LOCAL_STOPPED", "本地语音引擎已停止");
const failed = () => voiceError(503, "VOICE_LOCAL_FAILED", "本地语音引擎启动或运行失败，请检查插件文件和 PowerShell 可用性");

function size(file) {
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  return st?.isFile() ? st.size : 0;
}
function inspect(paths, config) {
  const binaryPath = config.customBinaryPath || paths.binary;
  const modelDir = config.customModelDir || paths.modelDir;
  let binDir = path.dirname(binaryPath);
  if (config.customBinaryPath && !size(path.join(binDir, "sherpa-onnx-c-api.dll"))) {
    binDir = path.resolve(binDir, "..", "lib");
  }
  const runtime = Object.entries(hashes).map(([name, hash]) => [name === exe ? binaryPath : path.join(binDir, name), hash]);
  const model = Object.entries(MODEL_FILES).map(([name, item]) => [path.join(modelDir, name), item.sha256, item.bytes]);
  const runtimeInstalled = runtime.every(([file]) => size(file) > 0);
  const modelInstalled = model.every(([file, , bytes]) => size(file) === bytes);
  return { binaryPath, binDir, modelDir, runtimeInstalled, modelInstalled, files: runtime.concat(model) };
}

const integrity = () => voiceError(409, "VOICE_LOCAL_INTEGRITY", "语音文件校验失败，请重新安装或使用指定版本的官方文件");

function identity(stat) {
  const { dev, ino, birthtimeNs, size, mtimeMs, mtimeNs, ctimeNs } = stat;
  return { dev, ino, birthtimeNs, size, mtimeMs, mtimeNs, ctimeNs };
}

function fingerprint([file, sha256, bytes]) {
  const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!stat?.isFile() || !stat.size || (bytes != null && stat.size !== BigInt(bytes))) throw integrity();
  return { path: file, realPath: fs.realpathSync.native(file), sha256, ...identity(stat) };
}

async function verifyFile(entry, signal) {
  const handle = await fs.promises.open(entry.path, "r");
  try {
    // Hash the same file we inspected, even if a directory changed while opening it.
    if (!isDeepStrictEqual(identity(await handle.stat({ bigint: true })), identity(entry))) throw integrity();
    signal.throwIfAborted();
    const hash = crypto.createHash("sha256");
    const stream = handle.createReadStream({ signal, highWaterMark: 1024 * 1024, autoClose: false });
    for await (const part of stream) hash.update(part);
    if (hash.digest("hex") !== entry.sha256) throw integrity();
  } finally { await handle.close(); }
}

function createFileVerifier() {
  // One in-memory manifest per host. Never trust a sidecar supplied with an import.
  let cached;
  async function verify(files, signal, installDir) {
    signal.throwIfAborted();
    const previous = cached;
    cached = null;
    const entries = files.map(fingerprint);
    const samePaths = previous && previous.installDir === installDir && previous.entries.length === entries.length &&
      entries.every((item, i) => previous.entries[i].path === item.path && previous.entries[i].realPath === item.realPath);
    for (const [i, entry] of entries.entries()) {
      signal.throwIfAborted();
      // Missing inode/change-time support means rehashing rather than relying on mtime alone.
      if (samePaths && entry.ino && entry.ctimeNs && isDeepStrictEqual(previous.entries[i], entry)) continue;
      await verifyFile(entry, signal);
    }
    signal.throwIfAborted();
    // A cache hit on an early DLL can become stale while hashing a later model.
    if (!isDeepStrictEqual(files.map(fingerprint), entries)) throw integrity();
    cached = { installDir, entries };
  }
  verify.clear = () => { cached = null; };
  return verify;
}

function killWorkerTree(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  if (!child.killed) {
    try { child.kill(); } catch {}
  }
  // On Windows, PowerShell Add-Type spawns csc.exe; killing only powershell.exe
  // can orphan csc.exe and keep stdio pipes open past timeout.
  if (process.platform === "win32" && Number.isInteger(child.pid) && child.pid > 0) {
    const taskkill = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe");
    try {
      const killer = execFile(taskkill, ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, timeout: 4000 }, () => {});
      killer.unref?.();
    } catch {}
  }
}

function createLocalSherpa({ dataDir, installer = createVoiceInstaller({ dataDir }), spawn = spawnSherpa,
  verify = createFileVerifier(), supported = process.platform === "win32" && process.arch === "x64", startTimeoutMs = 45000 }) {
  const { paths } = installer;
  const sessions = new Map();
  let engine = null, idle, closing = false, removing = false, lastError = "", nextId = 0;

  function status(config) {
    const usingCustomPaths = !!(config.customBinaryPath || config.customModelDir);
    const info = { platformSupported: supported, installDir: paths.installDir, usingCustomPaths,
      managedInstalled: false, diskBytes: 0, runtimeInstalled: false, modelInstalled: false, installed: false,
      starting: !!engine && !engine.ready && !engine.abort.signal.aborted, running: !!engine?.ready,
      port: null, installJob: installer.getJob(), lastError };
    if (!supported) return { ...info, lastError: "本地离线引擎仅支持 Windows x64" };
    try {
      const { runtimeInstalled, modelInstalled, modelDir, binaryPath } = inspect(paths, config);
      const managedFiles = [...Object.keys(hashes).map(name => path.join(paths.binDir, name)),
        ...Object.keys(MODEL_FILES).map(name => path.join(paths.modelDir, name))];
      info.diskBytes = managedFiles.reduce((n, file) => n + size(file), 0);
      info.managedInstalled = !!size(path.join(paths.installDir, ".huixin-voice-v1"));
      const installed = runtimeInstalled && modelInstalled;
      const managedIncomplete = Boolean(info.managedInstalled && !installed && !usingCustomPaths);
      if (!installed && usingCustomPaths) info.lastError = missing().message;
      return { ...info, installed, managedIncomplete, runtimeInstalled, modelInstalled, modelDir, binaryPath };
    } catch {
      return { ...info, lastError: "无法检查语音插件，请检查文件路径和目录权限" };
    }
  }

  function scheduleIdle() {
    clearTimeout(idle);
    if (!engine?.ready || sessions.size || !engine.minutes) return;
    idle = setTimeout(() => stop().catch(() => { lastError = "未能停止本地语音进程"; }), engine.minutes * 60000);
    idle.unref();
  }

  function disconnect(current) {
    if (engine !== current) return;
    clearTimeout(idle);
    current.ready = false;
    const clients = [...sessions.values()];
    sessions.clear();
    for (const client of clients) client.onClose();
  }

  function launch(current, options) {
    const { signal } = current.abort;
    const child = current.child = spawn(options);
    const ready = Promise.withResolvers();
    const exited = Promise.withResolvers();
    current.exited = exited.promise;
    let tail = "";
    function terminate() {
      disconnect(current);
      ready.reject(signal.reason || failed());
      killWorkerTree(child);
    }
    function crash() {
      if (!signal.aborted) {
        lastError = failed().message;
        current.abort.abort(failed());
      }
    }
    function settleExit() {
      crash();
      signal.removeEventListener("abort", terminate);
      if (engine === current) engine = null;
      exited.resolve();
    }
    signal.addEventListener("abort", terminate, { once: true });
    child.on("error", crash);
    child.stdin.on("error", crash);
    child.stdout.on("error", crash);
    child.stderr.resume(); // Never persist or forward native diagnostics.
    child.once("exit", settleExit);
    child.once("close", settleExit);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", chunk => {
      if (signal.aborted) return;
      tail += chunk;
      if (tail.length > 512 * 1024) return crash();
      const lines = tail.split("\n");
      tail = lines.pop();
      for (const line of lines) {
        let msg;
        try { msg = JSON.parse(line); } catch { return crash(); }
        if (msg?.ready === true) { ready.resolve(); continue; }
        const session = sessions.get(msg?.id);
        if (!session) continue; // cancelled while inference was in flight
        if (msg.done) session.onMessage("Done!");
        else if (typeof msg.text === "string" && Number.isInteger(msg.segment)) {
          session.onMessage(JSON.stringify({ text: msg.text, segment: msg.segment, is_final: !!msg.is_final }));
        } else session.onClose();
      }
    });
    return ready.promise;
  }

  async function boot(current, config) {
    const { signal } = current.abort;
    const timer = setTimeout(() => current.abort.abort(voiceError(504, "VOICE_LOCAL_TIMEOUT", "本地语音引擎启动超时")), startTimeoutMs);
    try {
      const info = inspect(paths, config);
      if (!info.runtimeInstalled || !info.modelInstalled) throw missing();
      await verify(info.files, signal, paths.installDir);
      signal.throwIfAborted();
      await launch(current, { binDir: info.binDir, modelDir: info.modelDir, numThreads: config.numThreads });
      signal.throwIfAborted();
      current.ready = true;
      lastError = "";
      scheduleIdle();
    } catch (cause) {
      const error = signal.aborted ? signal.reason : publicVoiceError(cause);
      if (error.code !== "VOICE_LOCAL_TIMEOUT" && error.code !== "VOICE_LOCAL_STOPPED") verify.clear?.();
      if (error.code !== "VOICE_LOCAL_STOPPED") lastError = error.message;
      if (!current.child && engine === current) engine = null;
      throw error;
    } finally { clearTimeout(timer); }
  }

  function start(config) {
    if (!supported) throw voiceError(409, "VOICE_UNSUPPORTED", "本地离线引擎仅支持 Windows x64");
    if (closing || removing || engine?.abort.signal.aborted) throw stopped();
    if (engine) {
      scheduleIdle();
      return engine.start;
    }
    const current = engine = { abort: new AbortController(), minutes: config.idleShutdownMinutes, ready: false };
    current.start = boot(current, config);
    return current.start;
  }

  async function stop() {
    const current = engine;
    if (!current) return;
    current.abort.abort(stopped());
    await current.start.catch(() => {}); // the original start caller receives its rejection
    if (current.exited) {
      let timer;
      try {
        await Promise.race([current.exited, new Promise((_, reject) => {
          timer = setTimeout(() => reject(voiceError(503, "VOICE_STOP_FAILED", "语音引擎未确认退出")), 3000);
        })]);
      } finally { clearTimeout(timer); }
    }
  }

  function openStream(callbacks) {
    if (!engine?.ready) throw stopped();
    const current = engine;
    clearTimeout(idle);
    const id = ++nextId;
    sessions.set(id, callbacks);
    let finished = false;
    function frame(size, data) {
      const packet = Buffer.allocUnsafe(8 + (data?.length || 0));
      packet.writeUInt32LE(id);
      packet.writeInt32LE(size, 4);
      if (data) data.copy(packet, 8);
      current.child.stdin.write(packet);
    }
    return {
      send(data) {
        if (finished || !sessions.has(id)) throw stopped();
        if (current.child.stdin.writableLength > 4 * 1024 * 1024) {
          throw voiceError(503, "VOICE_BUSY", "本地语音识别繁忙，请稍后重试");
        }
        finished = data === "Done";
        if (finished) frame(0);
        else frame(data.length, data);
      },
      close() {
        if (!sessions.delete(id)) return;
        if (!finished && current.ready) frame(-1);
        scheduleIdle();
      },
    };
  }

  return {
    start, stop, status, openStream,
    install(mirror) {
      if (removing || closing) throw stopped();
      verify.clear?.();
      lastError = "";
      return installer.install(mirror);
    },
    cancel: () => installer.cancel(),
    async uninstall() {
      if (removing || closing) throw stopped();
      removing = true;
      try { await stop(); verify.clear?.(); await installer.uninstall(); lastError = ""; }
      finally { removing = false; }
    },
    async close() {
      closing = true;
      await Promise.all([stop(), installer.close()]);
    },
  };
}

module.exports = { createLocalSherpa, createFileVerifier };
