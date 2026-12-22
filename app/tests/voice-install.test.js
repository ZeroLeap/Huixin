"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { execFileSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { setTimeout: wait } = require("node:timers/promises");
const { createVoiceInstaller, MODEL_BYTES, RUNTIME_BYTES } = require("../lib/voice-install");

const runtime = "sherpa-onnx-v2.0.4-win-x64-shared-MT-Release-no-tts";
const model = "sherpa-onnx-streaming-paraformer-bilingual-zh-en";
const tar = process.platform === "win32" ? path.join(process.env.SystemRoot, "System32", "tar.exe") : "tar";
const digest = data => ({ bytes: data.length, sha256: createHash("sha256").update(data).digest("hex") });

function temp(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "huixin voice 语音-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  return root;
}

function pack(root, prefix, files) {
  for (const [name, body] of Object.entries(files)) {
    const file = path.join(root, prefix, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body);
  }
  execFileSync(tar, ["-cjf", "test.tar.bz2", prefix], { cwd: root, windowsHide: true });
  return fs.readFileSync(path.join(root, "test.tar.bz2"));
}

// Test the actual tar process with tiny fixtures. No network or plugin
// executable is invoked, and the real data directory is never consulted.
function fixture(t, override) {
  const dataDir = temp(t);
  const runtimeTar = pack(dataDir, runtime, {
    "bin/sherpa-onnx-online-websocket-server.exe": "server",
    "bin/onnxruntime.dll": "onnx",
    "bin/onnxruntime_providers_shared.dll": "providers",
    "lib/sherpa-onnx-c-api.dll": "api",
    "bin/unused.exe": "extra"
  });
  const files = {
    "encoder.int8.onnx": Buffer.from("encoder"),
    "decoder.int8.onnx": Buffer.from("decoder"),
    "tokens.txt": Buffer.from("中 0\n英 1\n")
  };
  const modelTar = pack(dataDir, model, { ...files, "encoder.onnx": "extra" });
  const manifest = { runtime: digest(runtimeTar), archive: digest(modelTar), files: {} };
  for (const [name, data] of Object.entries(files)) manifest.files[name] = digest(data);
  const requests = [];
  const installer = createVoiceInstaller({
    dataDir, manifest, platformSupported: true,
    async fetchImpl(raw, options) {
      const url = new URL(raw);
      requests.push(url);
      const name = path.posix.basename(url.pathname);
      const data = name.startsWith(runtime) ? runtimeTar : name.startsWith(model) ? modelTar : files[name];
      return override?.({ data, name, url, options }) || new Response(data);
    }
  });
  t.after(() => installer.close());
  return { installer, dataDir, requests };
}

async function until(installer, condition) {
  for (let i = 0; i < 500; i++) {
    const job = installer.getJob();
    if (condition(job)) return job;
    await wait(10);
  }
  assert.fail("Timed out waiting for installer, last state " + JSON.stringify(installer.getJob()));
}
const finished = installer => until(installer, job => ["done", "error", "cancelled"].includes(job.state));

test("voice installer deduplicates requests, falls back per file and publishes a complete managed directory", async t => {
  const { installer, dataDir, requests } = fixture(t, ({ name, url, options }) => {
    assert.equal(options.redirect, "manual");
    if (name === "encoder.int8.onnx" && url.hostname === "hf-mirror.com") return new Response(null, { status: 503 });
    if (url.hostname === "github.com") return Response.redirect("https://release-assets.githubusercontent.com/" + name);
  });
  const { paths } = installer;
  assert.equal(installer.getJob(), null);
  const start = installer.install();
  assert.equal(start.state, "downloading");
  assert.deepEqual(installer.install(), start);
  start.percent = 75;
  assert.equal(installer.getJob().percent, 0);
  assert.equal(fs.existsSync(paths.installDir), false);
  const job = await finished(installer);
  assert.equal(job.state, "done", job.error);
  assert.equal(job.downloadedBytes, job.totalBytes);
  assert.equal(job.percent, 100);
  assert.deepEqual(requests.map(url => url.hostname), [
    "github.com", "release-assets.githubusercontent.com", "hf-mirror.com", "huggingface.co", "hf-mirror.com", "hf-mirror.com"
  ]);
  assert.equal(fs.readFileSync(paths.binary, "utf8"), "server");
  assert.equal(fs.readFileSync(path.join(paths.binDir, "sherpa-onnx-c-api.dll"), "utf8"), "api");
  assert.equal(fs.existsSync(path.join(paths.binDir, "unused.exe")), false);
  assert.deepEqual(fs.readdirSync(paths.modelDir).sort(), ["decoder.int8.onnx", "encoder.int8.onnx", "tokens.txt"]);
  assert.throws(() => installer.install(), { code: "voice_installed" });
  const sibling = path.join(dataDir, "voice", "config.json");
  fs.writeFileSync(sibling, "{}");
  const custom = path.join(paths.modelDir, "custom.txt");
  fs.writeFileSync(custom, "preserve");
  await assert.rejects(installer.uninstall(), { code: "voice_unmanaged" });
  assert.equal(fs.readFileSync(custom, "utf8"), "preserve");
  assert.ok(fs.existsSync(paths.binary));
  fs.unlinkSync(custom);
  fs.unlinkSync(paths.binary); // Recover an interrupted, partial uninstall.
  await installer.uninstall();
  assert.equal(fs.existsSync(paths.installDir), false);
  assert.equal(fs.readFileSync(sibling, "utf8"), "{}");
  assert.equal(installer.getJob(), null);
});

test("explicit GitHub mirror verifies the full archive and keeps only int8 components", async t => {
  const { installer, requests } = fixture(t);
  installer.install("github");
  const job = await finished(installer);
  assert.equal(job.state, "done", job.error);
  assert.equal(job.totalBytes, job.downloadedBytes);
  assert.equal(requests.length, 2);
  assert.match(requests[1].pathname, /asr-models/);
  assert.deepEqual(fs.readdirSync(installer.paths.modelDir).sort(), ["decoder.int8.onnx", "encoder.int8.onnx", "tokens.txt"]);
});

test("cancel, uninstall, and shutdown abort in-flight .part writes and release the installer", async t => {
  const { installer, dataDir, requests } = fixture(t, ({ data }) => new Response(new ReadableStream({
    start(controller) { controller.enqueue(data.subarray(0, 10)); }
  })));
  const parent = path.join(dataDir, "voice");
  installer.install();
  await installer.cancel();
  assert.equal(requests.length, 0);
  for (const action of ["cancel", "uninstall", "close"]) {
    installer.install();
    await until(installer, job => job.downloadedBytes === 10 && fs.readdirSync(parent, { recursive: true }).some(name => name.endsWith(".part")));
    assert.equal(fs.existsSync(installer.paths.installDir), false);
    await installer[action]();
    assert.equal(installer.getJob()?.state ?? null, action === "uninstall" ? null : "cancelled");
    assert.deepEqual(fs.readdirSync(parent), []);
  }
  assert.throws(() => installer.install(), { code: "voice_busy" });
});

test("rejects corrupt files, untrusted redirects and upstream error details without publishing a directory", async t => {
  const { installer, dataDir, requests } = fixture(t, ({ name }) => {
    if (mode === 0 && name === "tokens.txt") return new Response("x".repeat(12));
    if (mode === 1) return Response.redirect("http://127.0.0.1:1/secret");
    if (mode === 2) throw new Error("secret");
    if (mode === 3) return new Response("short");
  });
  let mode;
  for (mode = 0; mode < 4; mode++) {
    installer.install("hf-mirror");
    const job = await finished(installer);
    assert.equal(job.state, "error");
    assert.ok(job.error);
    assert.doesNotMatch(job.error, /secret/);
    assert.deepEqual(fs.readdirSync(path.join(dataDir, "voice")), []);
  }
  assert.ok(!requests.some(url => url.hostname === "127.0.0.1"));
});

test("refuses unmanaged installations, redirected directories, unsupported platforms and arbitrary download URLs", async t => {
  const dataDir = temp(t);
  const installer = createVoiceInstaller({ dataDir, platformSupported: true });
  assert.equal(RUNTIME_BYTES + MODEL_BYTES, 269629659);
  assert.throws(() => installer.install("https://example.org"), { code: "voice_invalid_mirror" });
  assert.throws(() => createVoiceInstaller({ dataDir, platformSupported: false }).install(), { code: "voice_unsupported" });
  fs.mkdirSync(installer.paths.installDir, { recursive: true });
  await assert.rejects(installer.uninstall(), { code: "voice_unmanaged" });
  assert.ok(fs.existsSync(installer.paths.installDir));
  const other = temp(t);
  fs.symlinkSync(path.join(dataDir, "voice"), path.join(other, "voice"), "junction");
  const redirected = createVoiceInstaller({ dataDir: other, platformSupported: true });
  assert.throws(() => redirected.install(), { code: "voice_install_storage" });
  await assert.rejects(redirected.uninstall(), { code: "voice_install_storage" });
});

test("incomplete managed installation repairs incrementally, reuses verified models, and still refuses unmanaged files", async t => {
  const { installer, requests } = fixture(t);
  const { paths } = installer;
  installer.install("hf-mirror");
  const initial = await finished(installer);
  assert.equal(initial.state, "done", initial.error);
  requests.length = 0;

  // Scenario 1: Exact user bug — onnxruntime.dll missing while verified models exist
  const onnxDll = path.join(paths.binDir, "onnxruntime.dll");
  fs.unlinkSync(onnxDll);
  const repairJob = installer.install("hf-mirror");
  assert.equal(repairJob.state, "downloading");
  assert.match(repairJob.stageLabel, /补齐/);
  const repaired = await finished(installer);
  assert.equal(repaired.state, "done", repaired.error);
  assert.equal(repaired.percent, 100);
  assert.equal(fs.readFileSync(onnxDll, "utf8"), "onnx");
  // Only the runtime archive should be fetched; all 3 verified model files were reused!
  assert.equal(requests.length, 1);
  assert.match(requests[0].pathname, /sherpa-onnx-v2\.0\.4/);

  // Scenario 2: Missing one model + corrupted another -> reuses valid model & re-downloads missing/corrupted
  requests.length = 0;
  fs.unlinkSync(path.join(paths.modelDir, "decoder.int8.onnx"));
  fs.writeFileSync(path.join(paths.modelDir, "tokens.txt"), "CORRUPTED");
  installer.install("hf-mirror");
  const repairedModels = await finished(installer);
  assert.equal(repairedModels.state, "done", repairedModels.error);
  assert.equal(fs.readFileSync(path.join(paths.modelDir, "decoder.int8.onnx"), "utf8"), "decoder");
  assert.equal(fs.readFileSync(path.join(paths.modelDir, "tokens.txt"), "utf8"), "中 0\n英 1\n");
  assert.deepEqual(
    requests.map(u => path.posix.basename(u.pathname)).sort(),
    ["decoder.int8.onnx", "tokens.txt"]
  );

  // Scenario 3: Foreign unmanaged file inside incomplete managed dir MUST STILL be rejected
  fs.unlinkSync(onnxDll);
  const foreign = path.join(paths.binDir, "custom-user-file.txt");
  fs.writeFileSync(foreign, "keep-me");
  assert.throws(() => installer.install("hf-mirror"), { code: "voice_installed" });
  assert.equal(fs.readFileSync(foreign, "utf8"), "keep-me");
});
