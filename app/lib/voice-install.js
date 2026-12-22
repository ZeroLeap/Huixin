"use strict";

const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { Readable, Transform } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const { voiceError } = require("./voice-errors");

const tar = promisify(execFile);
const windows = process.platform === "win32";
const systemRoot = process.env.SystemRoot || "C:\\Windows";
const tarPath = windows ? path.join(systemRoot, "System32", "tar.exe") : "tar";
const MIRRORS = Object.freeze(["auto", "hf-mirror", "huggingface", "github"]);
const releases = "https://github.com/k2-fsa/sherpa-onnx/releases/download";
const runtime = "sherpa-onnx-v2.0.4-win-x64-shared-MT-Release-no-tts";
const model = "sherpa-onnx-streaming-paraformer-bilingual-zh-en";
const serverExe = "sherpa-onnx-online-websocket-server.exe";
const binaries = ["bin/" + serverExe, "bin/onnxruntime.dll", "bin/onnxruntime_providers_shared.dll", "lib/sherpa-onnx-c-api.dll"];
const marker = ".huixin-voice-v1";
const markerValue = "v2.0.4\n";

// GitHub v2.0.4 asset digest, asr-models/checksum.txt, and Hugging Face
// csukuangfj/<model> at 8e40c43232a1c5c66c82111efc5820d3accca11b.
const release = {
  runtime: { bytes: 32427158, sha256: "156c0bc9d11c2e487988af145b1884e52b407930e4fbe5f0ff16fb65c7a639a8" },
  archive: { bytes: 1047319737, sha256: "5462a1fce42693deae572af1e8c4687124b12aa85fe61ff4d3168bb5280e205f" },
  runtimeFiles: {
    [serverExe]: "41e02b8aa2fa271c8442dc38a31b0ecd436c290c842069ef35b00b43e94d58ff",
    "onnxruntime.dll": "7f66f939a881baf4f46a2216496798edf4a1429878b646d12674aa62f27d8a25",
    "onnxruntime_providers_shared.dll": "551d0e1fe4c227d8542314ba718d52f4379e0c7bfe729a37c59833a884e27b4d",
    "sherpa-onnx-c-api.dll": "7040c4df0b2ef8aceed05e63e5ed97fc23377122b84a6b86798695f879dac57e",
  },
  files: {
    "encoder.int8.onnx": { bytes: 165462184, sha256: "81a70226a8934e6ed92aa1d4fc486b428b5398e2f2619ed4897b7294cab90e9a" },
    "decoder.int8.onnx": { bytes: 71664561, sha256: "f3cca9f77bb9d93c8fcbfb63ae617b6b1ee96818df3aa3b151c40658fe38594f" },
    "tokens.txt": { bytes: 75756, sha256: "59aba8873a2ed1e122c25fee421e25f283b63290efbde85c1f01a853d83cb6e6" }
  }
};
Object.freeze(release.runtimeFiles);
for (const item of Object.values(release.files)) Object.freeze(item);
Object.freeze(release.files);
const totalModelBytes = files => Object.values(files).reduce((n, item) => n + item.bytes, 0);
const hosts = new Set(["github.com", "release-assets.githubusercontent.com", "objects.githubusercontent.com",
  "hf-mirror.com", "huggingface.co", "cdn-lfs.huggingface.co"]);
const downloadError = message => voiceError(502, "voice_download_failed", message);
const integrityError = () => downloadError("语音插件大小或 SHA-256 校验失败，请更换下载源后重试");
const storageError = () => voiceError(500, "voice_install_storage", "语音插件目录不可用，请检查磁盘空间与目录权限");

async function fetchAsset(url, fetchImpl, signal) {
  for (let hops = 0; hops <= 6; hops++) {
    signal.throwIfAborted();
    const target = new URL(url);
    if (target.protocol !== "https:" || target.username || target.password || target.port ||
        !(hosts.has(target.hostname) || target.hostname.endsWith(".hf.co"))) {
      throw downloadError("语音下载源跳转到不受信任的地址");
    }
    const res = await fetchImpl(target.href, { signal, redirect: "manual" });
    if (res.status === 200 && res.body) return res.body;
    await res.body?.cancel();
    const next = res.headers.get("location");
    if (![301, 302, 303, 307, 308].includes(res.status) || !next) {
      throw downloadError("语音插件下载失败，HTTP " + res.status);
    }
    url = new URL(next, target);
  }
  throw downloadError("语音插件下载跳转次数过多");
}

async function download(url, file, item, job, fetchImpl, signal) {
  const idle = new AbortController();
  // A slow but healthy connection can need more than 30 minutes for the
  // encoder. Bound total wall time by asset size as well as idle time.
  const limit = AbortSignal.timeout(Math.max(30 * 60, Math.ceil(item.bytes / 16384)) * 1000);
  const stop = AbortSignal.any([signal, idle.signal, limit]);
  const timer = setTimeout(() => idle.abort(), 300000);
  const hash = createHash("sha256");
  const prior = job.downloadedBytes;
  const part = file + ".part";
  try {
    const body = await fetchAsset(url, fetchImpl, stop);
    // Attach the AbortSignal directly to the reader as well as the file
    // pipeline. Cancelling must wake a stalled Web Streams read immediately.
    await pipeline(Readable.fromWeb(body, { signal: stop }), new Transform({
      transform(chunk, encoding, done) {
        timer.refresh();
        job.downloadedBytes += chunk.length;
        if (job.downloadedBytes - prior > item.bytes) return done(integrityError());
        job.percent = Math.floor(job.downloadedBytes * 98 / job.totalBytes);
        hash.update(chunk);
        done(null, chunk);
      }
    }), fs.createWriteStream(part, { flags: "wx", mode: 0o600 }), { signal: stop });
    if (job.downloadedBytes - prior !== item.bytes || hash.digest("hex") !== item.sha256) throw integrityError();
    await fsp.rename(part, file);
  } catch (err) {
    await fsp.rm(part, { force: true });
    job.downloadedBytes = prior;
    job.percent = Math.floor(prior * 98 / job.totalBytes);
    signal.throwIfAborted();
    if (err.code === "voice_download_failed") throw err;
    if (["ENOSPC", "ENOENT", "EACCES", "EPERM", "EBUSY", "EIO"].includes(err.code)) throw storageError();
    throw downloadError(stop.aborted ? "语音插件下载超时" : "语音插件下载失败，请检查网络或更换下载源");
  } finally {
    clearTimeout(timer);
  }
}

// Only the hash-pinned archives reach the system tar. Never unpack extra
// commands, examples, or the unquantized models into the managed directory.
async function extract(stage, archive, dir, strip, entries, signal) {
  try {
    await tar(tarPath, ["-xjf", archive, "-C", dir, "--strip-components", String(strip), ...entries], {
      cwd: stage, windowsHide: true, timeout: 300000, signal,
      env: windows ? { SystemRoot: systemRoot, PATH: path.join(systemRoot, "System32") } : undefined
    });
    await fsp.unlink(path.join(stage, archive));
  } catch {
    signal.throwIfAborted();
    throw voiceError(500, "voice_extract_failed", "语音插件解压失败，请检查系统 tar、磁盘空间与目录权限");
  }
}

function safeDirectory(dir) {
  const info = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (info && (!info.isDirectory() || info.isSymbolicLink())) throw storageError();
  return !!info;
}

function inspectManagedLayout({ installDir, binDir, modelDir }, manifest) {
  const stamp = path.join(installDir, marker);
  const info = fs.lstatSync(stamp, { throwIfNoEntry: false });
  if (!info?.isFile() || info.size !== markerValue.length || fs.readFileSync(stamp, "utf8") !== markerValue) {
    return { managed: false };
  }
  const binaryNames = binaries.map(name => path.basename(name));
  const modelNames = Object.keys(manifest.files);
  if (fs.readdirSync(installDir).some(name => ![marker, "bin", "model"].includes(name))) {
    return { managed: false };
  }
  for (const [dir, names] of [[binDir, binaryNames], [modelDir, modelNames]]) {
    if (!safeDirectory(dir)) continue;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !names.includes(entry.name)) return { managed: false };
    }
  }
  const runtimePresent = binaryNames.every(name => {
    const st = fs.lstatSync(path.join(binDir, name), { throwIfNoEntry: false });
    return Boolean(st?.isFile() && st.size > 0);
  });
  const missingModels = [];
  const presentModels = [];
  for (const [name, item] of Object.entries(manifest.files)) {
    const st = fs.lstatSync(path.join(modelDir, name), { throwIfNoEntry: false });
    if (st?.isFile() && st.size === item.bytes) presentModels.push(name);
    else missingModels.push(name);
  }
  return {
    managed: true,
    complete: runtimePresent && missingModels.length === 0,
    runtimePresent,
    presentModels,
    missingModels,
  };
}

async function hashFileHex(file, signal) {
  const hash = createHash("sha256");
  for await (const chunk of fs.createReadStream(file, { signal })) hash.update(chunk);
  return hash.digest("hex");
}

async function removeManagedFiles({ installDir, binDir, modelDir }) {
  const stamp = path.join(installDir, marker);
  const info = fs.lstatSync(stamp, { throwIfNoEntry: false });
  const unmanaged = () => voiceError(409, "voice_unmanaged", "目录中含有未托管文件或缺少安装标记，已保留");
  if (!info?.isFile() || info.size !== markerValue.length || fs.readFileSync(stamp, "utf8") !== markerValue) throw unmanaged();
  const allowed = [
    [binDir, binaries.map(name => path.basename(name))],
    [modelDir, Object.keys(release.files)]
  ];
  if (fs.readdirSync(installDir).some(name => ![marker, "bin", "model"].includes(name))) throw unmanaged();
  const files = [];
  const dirs = [];
  for (const [dir, names] of allowed) {
    if (!safeDirectory(dir)) continue;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !names.includes(entry.name)) throw unmanaged();
      files.push(path.join(dir, entry.name));
    }
    dirs.push(dir);
  }
  // A locked DLL may interrupt uninstall. Keep the marker until all managed
  // files are gone so a later attempt can finish safely.
  for (const file of files) await fsp.unlink(file);
  for (const dir of dirs) await fsp.rmdir(dir);
  await fsp.unlink(stamp);
  await fsp.rmdir(installDir);
}

function createVoiceInstaller({ dataDir, fetchImpl = globalThis.fetch, manifest = release,
  platformSupported = windows && process.arch === "x64" }) {
  const parent = path.resolve(dataDir, "voice");
  const installDir = path.join(parent, "sherpa-paraformer");
  const binDir = path.join(installDir, "bin");
  const modelDir = path.join(installDir, "model");
  const paths = Object.freeze({ installDir, binDir, binary: path.join(binDir, serverExe), modelDir });
  let job = null;
  let active = null;
  let abort = null;
  let removing = false;
  let closed = false;

  async function tryReuseRuntime(bin, signal) {
    const binaryNames = binaries.map(name => path.basename(name));
    const expectedHashes = manifest.runtimeFiles || null;
    for (const name of binaryNames) {
      signal.throwIfAborted();
      const src = path.join(binDir, name);
      const st = await fsp.lstat(src).catch(() => null);
      if (!st?.isFile() || !st.size) return false;
      if (expectedHashes && expectedHashes[name]) {
        const digest = await hashFileHex(src, signal);
        if (digest !== expectedHashes[name]) return false;
      }
      await fsp.copyFile(src, path.join(bin, name));
    }
    return true;
  }

  async function tryReuseModelFile(models, name, item, signal) {
    signal.throwIfAborted();
    const src = path.join(modelDir, name);
    const st = await fsp.lstat(src).catch(() => null);
    if (!st?.isFile() || st.size !== item.bytes) return false;
    const digest = await hashFileHex(src, signal);
    if (digest !== item.sha256) return false;
    await fsp.copyFile(src, path.join(models, name));
    return true;
  }

  async function prepare(stage, mirror, signal, repairPlan) {
    const bin = path.join(stage, "bin");
    const models = path.join(stage, "model");
    await fsp.mkdir(bin);
    await fsp.mkdir(models);
    const fetchFile = (url, file, item) => download(url, file, item, job, fetchImpl, signal);

    let reusedRuntime = false;
    if (repairPlan?.runtimePresent) {
      Object.assign(job, { state: "verifying", stageLabel: "校验已有推理引擎文件" });
      reusedRuntime = await tryReuseRuntime(bin, signal);
      if (!reusedRuntime) {
        // An existing binary failed verification; clean bin stage and download fresh runtime.
        for (const entry of await fsp.readdir(bin)) await fsp.unlink(path.join(bin, entry));
        job.totalBytes += manifest.runtime.bytes;
      }
    }
    if (!reusedRuntime) {
      Object.assign(job, { state: "downloading", stageLabel: "下载 sherpa-onnx v2.0.4" });
      await fetchFile(releases + "/v2.0.4/" + runtime + ".tar.bz2", path.join(stage, "runtime.tar.bz2"), manifest.runtime);
      Object.assign(job, { state: "extracting", stageLabel: "解压 sherpa-onnx v2.0.4" });
      await extract(stage, "runtime.tar.bz2", "bin", 2, binaries.map(name => runtime + "/" + name), signal);
    }

    const needDownloadModels = [];
    if (repairPlan?.presentModels?.length) {
      Object.assign(job, { state: "verifying", stageLabel: "校验已有语音模型文件" });
      for (const [name, item] of Object.entries(manifest.files)) {
        if (repairPlan.presentModels.includes(name) && await tryReuseModelFile(models, name, item, signal)) {
          continue;
        }
        if (repairPlan.presentModels.includes(name)) {
          // Was expected reusable but failed SHA-256; account for its download bytes.
          job.totalBytes += item.bytes;
        }
        needDownloadModels.push([name, item]);
      }
    } else {
      for (const entry of Object.entries(manifest.files)) needDownloadModels.push(entry);
    }

    if (needDownloadModels.length > 0) {
      job.state = "downloading";
      if (mirror === "github") {
        job.stageLabel = "下载 GitHub 完整模型包（约 1 GB）";
        await fetchFile(releases + "/asr-models/" + model + ".tar.bz2", path.join(stage, "model.tar.bz2"), manifest.archive);
        Object.assign(job, { state: "extracting", stageLabel: "解压 Paraformer int8" });
        await extract(stage, "model.tar.bz2", "model", 1, needDownloadModels.map(([name]) => model + "/" + name), signal);
      } else {
        const sources = mirror === "auto" ? ["hf-mirror", "huggingface"] : [mirror];
        for (const [name, item] of needDownloadModels) {
          for (const source of sources) {
            signal.throwIfAborted();
            job.stageLabel = "下载 " + name + "（" + source + "）";
            const host = source === "hf-mirror" ? "hf-mirror.com" : "huggingface.co";
            try {
              await fetchFile("https://" + host + "/csukuangfj/" + model + "/resolve/main/" + name, path.join(models, name), item);
              break;
            } catch (err) {
              if (err.code !== "voice_download_failed" || source === sources.at(-1)) throw err;
            }
          }
        }
      }
    }
    Object.assign(job, { state: "verifying", stageLabel: "校验语音插件文件", percent: 99 });
    for (const entry of binaries) {
      const st = await fsp.lstat(path.join(bin, path.basename(entry)));
      if (!st.isFile() || !st.size) throw integrityError();
    }
    for (const [name, item] of Object.entries(manifest.files)) {
      const file = path.join(models, name);
      const st = await fsp.lstat(file);
      if (!st.isFile() || st.size !== item.bytes) throw integrityError();
      if (mirror === "github" && needDownloadModels.some(([n]) => n === name)) {
        if (await hashFileHex(file, signal) !== item.sha256) throw integrityError();
      }
    }
    await fsp.writeFile(path.join(stage, marker), markerValue, { flag: "wx" });
  }

  async function run(mirror, signal, repairPlan) {
    await fsp.mkdir(parent, { recursive: true });
    safeDirectory(parent);
    const stage = await fsp.mkdtemp(path.join(parent, ".voice-install-"));
    try {
      signal.throwIfAborted();
      await prepare(stage, mirror, signal, repairPlan);
      signal.throwIfAborted();
      // Avoid a cancellation window between the last check and publication.
      if (!safeDirectory(parent)) throw storageError();
      if (safeDirectory(installDir)) {
        if (!repairPlan) throw storageError();
        // Re-verify the existing directory is still a pure managed install before replacing.
        const currentLayout = inspectManagedLayout(paths, manifest);
        if (!currentLayout.managed) throw voiceError(409, "voice_unmanaged", "目录中含有未托管文件或缺少安装标记，已保留");
        await removeManagedFiles(paths);
      }
      fs.renameSync(stage, installDir);
      Object.assign(job, { state: "done", stageLabel: "安装完成", percent: 100 });
    } catch (err) {
      await fsp.rm(stage, { recursive: true, force: true, maxRetries: 3 });
      if (signal.aborted) Object.assign(job, { state: "cancelled", stageLabel: "已取消安装" });
      else throw err;
    }
  }

  function install(mirror = "auto") {
    if (!MIRRORS.includes(mirror)) throw voiceError(400, "voice_invalid_mirror", "无效的语音模型下载源");
    if (!platformSupported) throw voiceError(409, "voice_unsupported", "一键安装仅适用于 Windows x64");
    if (closed || removing) throw voiceError(409, "voice_busy", "语音插件正在关闭或卸载");
    if (active) return { ...job };
    let repairPlan = null;
    if (safeDirectory(parent) && safeDirectory(installDir)) {
      const layout = inspectManagedLayout(paths, manifest);
      if (!layout.managed || layout.complete) {
        throw voiceError(409, "voice_installed", "已存在语音插件目录，请先检查或卸载");
      }
      repairPlan = layout;
    }
    const needRuntimeBytes = repairPlan?.runtimePresent ? 0 : manifest.runtime.bytes;
    const missingModelNames = repairPlan ? repairPlan.missingModels : Object.keys(manifest.files);
    const needModelBytes = missingModelNames.length === 0
      ? 0
      : (mirror === "github"
        ? manifest.archive.bytes
        : missingModelNames.reduce((sum, name) => sum + manifest.files[name].bytes, 0));
    const initialTotal = Math.max(1, needRuntimeBytes + needModelBytes);
    const initialLabel = repairPlan
      ? (!repairPlan.runtimePresent ? "补齐下载 sherpa-onnx v2.0.4 运行库" : "补齐下载 Paraformer 语音模型")
      : "下载 sherpa-onnx v2.0.4";
    job = {
      state: "downloading", stageLabel: initialLabel, downloadedBytes: 0, percent: 0, error: "",
      totalBytes: initialTotal
    };
    abort = new AbortController();
    active = run(mirror, abort.signal, repairPlan).catch(err => {
      const error = ["voice_download_failed", "voice_extract_failed", "voice_unmanaged"].includes(err.code) ? err.message : storageError().message;
      Object.assign(job, { state: "error", stageLabel: "安装失败", error });
    }).finally(() => { active = null; abort = null; });
    return { ...job };
  }

  async function cancel() {
    abort?.abort();
    await active;
  }

  async function uninstall() {
    if (closed || removing) throw voiceError(409, "voice_busy", "语音插件正在关闭或卸载");
    removing = true;
    try {
      await cancel();
      if (safeDirectory(parent) && safeDirectory(installDir)) await removeManagedFiles(paths);
      job = null;
    } finally {
      removing = false;
    }
  }

  return {
    paths, getJob: () => job && { ...job }, install, cancel, uninstall,
    close() { closed = true; return cancel(); }
  };
}

module.exports = { createVoiceInstaller, MIRRORS, RUNTIME_BYTES: release.runtime.bytes,
  MODEL_BYTES: totalModelBytes(release.files), MODEL_FILES: release.files };
