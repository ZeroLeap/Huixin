"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { createHash, randomUUID } = require("node:crypto");
const { atomicJson, retryTransientFsSync } = require("./store-persistence");
const credentials = require("./win-keyring");
const macKeychain = require("./macos-keychain");
const { normalizeBaseUrl, createOpenAIProvider } = require("./voice-provider-openai");
const { createLocalSherpa } = require("./voice-local-sherpa");
const { MIRRORS } = require("./voice-install");
const { voiceError } = require("./voice-errors");

const PRESETS = [
  { id: "siliconflow", label: "硅基流动（SenseVoiceSmall）", baseUrl: "https://api.siliconflow.cn/v1", model: "FunAudioLLM/SenseVoiceSmall", needsKey: true },
  { id: "whisper-local", label: "本机 whisper-server（离线）", baseUrl: "http://127.0.0.1:8080/v1", model: "whisper-1", needsKey: false },
  { id: "groq", label: "Groq（Whisper Turbo）", baseUrl: "https://api.groq.com/openai/v1", model: "whisper-large-v3-turbo", needsKey: true },
  { id: "custom", label: "自定义 OpenAI 兼容接口", baseUrl: "", model: "", needsKey: false },
];
const defaults = {
  version: 1, enabled: true, provider: "sherpa-paraformer", triggerMode: "toggle", shortcut: "Alt+V",
  deviceId: "", insertSpace: false, language: "auto", prompt: "",
  local: {
    runtimeVersion: "v2.0.4", modelId: "streaming-paraformer-bilingual-zh-en-int8",
    mirror: "auto", customBinaryPath: "", customModelDir: "", numThreads: 2, idleShutdownMinutes: 10,
  },
  openai: { preset: PRESETS[0].id, baseUrl: PRESETS[0].baseUrl, model: PRESETS[0].model },
};

function check(valid) {
  if (!valid) throw voiceError(400, "VOICE_INVALID_CONFIG", "语音配置字段或取值无效");
}

function objectFields(obj, keys) {
  check(obj && typeof obj === "object" && !Array.isArray(obj) && Object.keys(obj).every(key => keys.includes(key)));
}

function string(value, max) {
  check(typeof value === "string" && value.length <= max && !/[\x00-\x1f\x7f]/.test(value));
  return value.trim();
}

function localPath(value, binary) {
  const file = string(value, 1024);
  if (!file) return "";
  check(/^[a-z]:[\\/]/i.test(file) && !/[:*?"<>|]/.test(file.slice(2)));
  if (binary) check(path.win32.basename(file).toLowerCase() === "sherpa-onnx-online-websocket-server.exe");
  return path.win32.normalize(file);
}

function validateConfig(previous, patch, fromFile = false) {
  objectFields(patch, Object.keys(defaults));
  if (Object.hasOwn(patch, "local")) objectFields(patch.local, Object.keys(defaults.local));
  if (Object.hasOwn(patch, "openai")) objectFields(patch.openai, [
    ...Object.keys(defaults.openai), ...(fromFile ? [] : ["apiKey", "clearApiKey", "hasApiKey", "destinationId"]),
  ]);
  const { apiKey, clearApiKey, hasApiKey, destinationId, ...publicFields } = patch.openai || {};
  const config = { ...previous, ...patch, local: { ...previous.local, ...patch.local }, openai: { ...previous.openai, ...publicFields } };
  const { local, openai } = config;
  check(config.version === 1 && typeof config.enabled === "boolean" && typeof config.insertSpace === "boolean");
  check(["sherpa-paraformer", "openai-compat"].includes(config.provider));
  check(["toggle", "hold"].includes(config.triggerMode) && ["auto", "zh", "en"].includes(config.language));
  config.prompt = string(config.prompt, 400);
  config.deviceId = string(config.deviceId, 512);
  config.shortcut = string(config.shortcut, 64);
  check(local.runtimeVersion === defaults.local.runtimeVersion && local.modelId === defaults.local.modelId);
  check(MIRRORS.includes(local.mirror) && Number.isInteger(local.numThreads) && local.numThreads >= 1 && local.numThreads <= 8);
  check(Number.isInteger(local.idleShutdownMinutes) && local.idleShutdownMinutes >= 0 && local.idleShutdownMinutes <= 1440);
  local.customBinaryPath = localPath(local.customBinaryPath, true);
  local.customModelDir = localPath(local.customModelDir, false);
  check(PRESETS.some(preset => preset.id === openai.preset));
  openai.model = string(openai.model, 256);
  openai.baseUrl = string(openai.baseUrl, 2048);
  if (openai.baseUrl) openai.baseUrl = normalizeBaseUrl(openai.baseUrl, openai.preset);
  if (config.provider === "openai-compat") check(openai.model && openai.baseUrl);
  check(clearApiKey === undefined || typeof clearApiKey === "boolean");
  if (apiKey !== undefined) {
    check(!clearApiKey && openai.baseUrl && typeof apiKey === "string" && /^[\x21-\x7e]{1,2560}$/.test(apiKey));
    check(!JSON.stringify(config).includes(apiKey));
  }
  return config;
}

const unavailable = (platform = process.platform) => voiceError(
  503,
  "protected_store_unavailable",
  platform === "darwin"
    ? "macOS 钥匙串不可用，请检查钥匙串访问权限后重试"
    : "Windows 凭据管理器不可用，请检查凭据后重试",
);
const invalidStore = () => voiceError(500, "VOICE_CONFIG_UNREADABLE", "无法读取语音配置，已保留原文件");
const wrongMode = () => voiceError(409, "VOICE_MODE_CHANGED", "语音输入已关闭或识别模式已变更，请刷新设置");
function defaultVoiceKeyring(platform = process.platform) {
  return platform === "darwin" ? macKeychain : credentials;
}
function destinationId({ config, keyId }) {
  const { preset, baseUrl, model } = config.openai;
  return createHash("sha256").update(JSON.stringify([preset, baseUrl, model, keyId])).digest("hex");
}

function createVoiceAsr({ dataDir, platform = process.platform, keyring = defaultVoiceKeyring(platform), local = createLocalSherpa({ dataDir }),
  provider = createOpenAIProvider(), assertWritable = () => {} }) {
  const file = path.resolve(dataDir, "voice-config.json");
  let state, closed = false, pending = Promise.resolve();
  function read() {
    if (state) return state;
    try {
      const stored = JSON.parse(retryTransientFsSync(() => fs.readFileSync(file, "utf8")));
      objectFields(stored, ["config", "keyId"]);
      check(stored.config?.version === 1 && (stored.keyId === null || /^[0-9a-f-]{36}$/.test(stored.keyId)));
      state = { config: validateConfig(defaults, stored.config, true), keyId: stored.keyId };
    } catch (error) {
      if (error.code !== "ENOENT") throw invalidStore();
      state = { config: defaults, keyId: null };
    }
    return state;
  }
  function snapshot() {
    const { config, keyId } = read();
    return { ok: true, config: { ...config, openai: { ...config.openai, hasApiKey: !!keyId, destinationId: destinationId(state) } },
      presets: PRESETS, localStatus: local.status(config.local) };
  }

  // A credential is scoped to a single data directory and exact normalized endpoint.
  // The client cannot supply a target name or select another stored credential.
  function target({ config, keyId }) {
    const scope = createHash("sha256").update(JSON.stringify([file, config.openai.baseUrl])).digest("hex");
    return "Huixin/Voice/" + scope + "/" + keyId;
  }
  async function credential(method, value) {
    let result;
    try { result = await keyring[method](value, { platform }); }
    catch { throw unavailable(platform); }
    if (!result?.ok) throw unavailable(platform);
    return result;
  }

  function writable() {
    if (closed) throw voiceError(503, "VOICE_CLOSED", "语音服务正在关闭");
    assertWritable();
  }
  async function save(patch) {
    writable();
    const previous = read();
    const config = validateConfig(previous.config, patch);
    const { apiKey, clearApiKey } = patch.openai || {};
    const keep = !clearApiKey && previous.config.openai.baseUrl === config.openai.baseUrl;
    const next = { config, keyId: apiKey ? randomUUID() : keep ? previous.keyId : null };
    if (apiKey) await credential("writeGenericCredential", {
      targetName: target(next), userName: "Huixin Voice", blobBase64: credentials.encodeCredentialBlobText(apiKey),
    });
    try {
      writable();
      atomicJson(file, next, fs, randomUUID());
      state = next;
    } catch (error) {
      if (apiKey) await credential("deleteGenericCredential", target(next));
      throw error;
    }
    const old = previous.config;
    try {
      if (!config.enabled || config.provider !== old.provider || JSON.stringify(old.local) !== JSON.stringify(config.local)) {
        await local.stop();
      }
    } finally {
      if (previous.keyId && previous.keyId !== next.keyId) {
        try { await credential("deleteGenericCredential", target(previous)); }
        catch {
          throw voiceError(
            503,
            "VOICE_KEY_CLEANUP_FAILED",
            platform === "darwin"
              ? "配置已保存，旧密钥已解除绑定，但未能从 macOS 钥匙串移除"
              : "配置已保存，旧密钥已解除绑定，但未能从 Windows 凭据管理器移除",
          );
        }
      }
    }
    return snapshot();
  }
  function saveConfig(patch) {
    const operation = pending.then(() => save(patch));
    pending = operation.then(() => undefined, () => undefined);
    return operation;
  }
  async function upstream(operation, args) {
    const before = read();
    const { config, keyId } = before;
    if (config.provider !== "openai-compat" || !config.enabled) throw wrongMode();
    if (args.destinationId !== undefined && destinationId(before) !== args.destinationId) throw wrongMode();
    let apiKey = "";
    if (keyId) {
      const result = await credential("readGenericCredential", target(before));
      if (!result.found || !result.blobBase64) throw unavailable(platform);
      apiKey = credentials.decodeCredentialBlobText(result.blobBase64).text;
      if (!apiKey) throw unavailable(platform);
    }
    if (closed || before !== state) throw wrongMode();
    return provider[operation]({ ...config.openai, apiKey, language: args.language ?? config.language,
      prompt: args.prompt ?? config.prompt, wav: args.wav, signal: args.signal });
  }
  async function start() {
    writable();
    const { config } = read();
    if (!config.enabled || config.provider !== "sherpa-paraformer") throw wrongMode();
    await local.start(config.local);
    if (closed || read().config !== config) throw wrongMode();
  }
  async function test(signal) {
    if (read().config.provider === "openai-compat") return upstream("test", { signal });
    const time = Date.now();
    await start();
    return { ok: true, latencyMs: Date.now() - time, localStatus: local.status(read().config.local),
      detail: "本地流式模型已载入，可试说验证识别效果" };
  }
  async function localAction(action, body) {
    objectFields(body, action === "install" ? ["mirror"] : []);
    const { config } = read();
    if (action === "install") {
      writable();
      const mirror = body.mirror === undefined ? config.local.mirror : body.mirror;
      check(MIRRORS.includes(mirror));
      await local.install(mirror);
    } else if (action === "start") await start();
    else if (action === "stop") await local.stop();
    else if (action === "cancel") await local.cancel();
    else if (action === "uninstall") { writable(); await local.uninstall(); }
    else throw voiceError(404, "VOICE_UNKNOWN_ACTION", "未知语音插件操作");
    return { ok: true, localStatus: local.status(read().config.local) };
  }
  return {
    snapshot, saveConfig, localAction, test,
    transcribe: args => upstream("transcribe", args),
    async stream(callbacks) {
      await start();
      if (callbacks.signal.aborted) throw wrongMode();
      return local.openStream(callbacks);
    },
    async close() {
      closed = true;
      await Promise.all([pending, local.close()]);
    },
  };
}

module.exports = { createVoiceAsr };
