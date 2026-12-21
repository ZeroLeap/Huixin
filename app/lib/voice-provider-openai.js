"use strict";

const dns = require("node:dns/promises");
const http = require("node:http");
const https = require("node:https");
const net = require("node:net");
const { Readable } = require("node:stream");
const { isPublicAddress, pinnedAddress } = require("./web-tools-host");
const { voiceError } = require("./voice-errors");

const isLocal = url => ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
const invalidEndpoint = () => voiceError(400, "voice_invalid_endpoint", "语音接口仅支持公网 HTTPS 或本机回环地址，不能包含凭据、查询参数或片段");

function normalizeBaseUrl(value, preset) {
  const raw = typeof value === "string" ? value.trim() : "";
  if (!/^https?:\/\/[^/]/i.test(raw) || raw.length > 2048 || /[\s\\?#\x00-\x1f\x7f]/.test(raw)) throw invalidEndpoint();
  let url;
  try { url = new URL(raw); } catch { throw invalidEndpoint(); }
  if (url.username || url.password || url.port === "0") throw invalidEndpoint();
  if (!isLocal(url)) {
    if (preset === "whisper-local") {
      throw voiceError(400, "voice_invalid_endpoint", "本机 whisper-server 仅接受回环地址，使用远程服务请选择自定义接口");
    }
    const host = url.hostname.replace(/^\[|\]$/g, "");
    if (url.protocol !== "https:" || (net.isIP(host) ? !isPublicAddress(host) : !host.includes(".") || /\.(?:localhost|local|internal)\.?$/.test(host))) {
      throw invalidEndpoint();
    }
  }
  const base = url.href.replace(/\/+$/, "");
  if (base.length > 2048) throw invalidEndpoint();
  return base;
}

// Reuse the workbench DNS policy and connect to the validated address directly.
// Node's Request serializes multipart with a matching boundary and filename.
async function pinnedFetch(target, options, lookup) {
  const url = new URL(target);
  const address = isLocal(url)
    ? (url.hostname === "[::1]" ? { address: "::1", family: 6 } : { address: "127.0.0.1", family: 4 })
    : await pinnedAddress(url, lookup, false, options.signal);
  const request = new Request(url, options);
  const payload = options.body ? Buffer.from(await request.arrayBuffer()) : null;
  options.signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const req = (url.protocol === "https:" ? https : http).request(url, {
      method: request.method, headers: Object.fromEntries(request.headers), agent: false,
      signal: options.signal, rejectUnauthorized: true, family: address.family,
      lookup(_host, opts, done) {
        done(null, opts.all ? [address] : address.address, opts.all ? undefined : address.family);
      }
    }, res => resolve({ status: res.statusCode, body: Readable.toWeb(res, { strategy: { highWaterMark: 1 } }) }));
    req.on("error", reject);
    req.end(payload);
  });
}

function wavDuration(wav) {
  const bad = () => voiceError(400, "voice_invalid_wav", "请提供 16 kHz、16 位、单声道 PCM WAV 录音");
  if (!Buffer.isBuffer(wav) || wav.length < 46 || wav.toString("latin1", 0, 4) !== "RIFF" ||
      wav.readUInt32LE(4) !== wav.length - 8 || wav.toString("latin1", 8, 12) !== "WAVE") throw bad();
  let pcm = false, samples = 0;
  for (let pos = 12; pos < wav.length;) {
    if (pos + 8 > wav.length) throw bad();
    const tag = wav.toString("latin1", pos, pos + 4);
    const size = wav.readUInt32LE(pos + 4);
    const start = pos + 8;
    pos = start + size + (size % 2);
    if (pos > wav.length) throw bad();
    if (tag === "fmt ") {
      if (pcm || size < 16 || wav.readUInt16LE(start) !== 1 || wav.readUInt16LE(start + 2) !== 1 ||
          wav.readUInt32LE(start + 4) !== 16000 || wav.readUInt32LE(start + 8) !== 32000 ||
          wav.readUInt16LE(start + 12) !== 2 || wav.readUInt16LE(start + 14) !== 16) throw bad();
      pcm = true;
    } else if (tag === "data") {
      if (!pcm || samples || !size || size % 2) throw bad();
      samples = size / 2;
    }
  }
  if (!samples) throw bad();
  return Math.round(samples / 16);
}

async function readJson(body) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of body) {
    bytes += chunk.byteLength;
    if (bytes > 1024 * 1024) return null;
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { return null; }
}

function upstreamError(status) {
  if (status === 401 || status === 403) return voiceError(502, "voice_auth_failed", "语音接口鉴权失败，请检查密钥和模型权限");
  if (status === 429) return voiceError(429, "voice_rate_limited", "语音接口请求过于频繁，请稍后重试");
  if (status >= 300 && status < 400) return voiceError(502, "voice_redirect", "语音接口返回重定向，请填写最终地址");
  return voiceError(502, "voice_upstream_failed", "语音接口请求失败，请检查服务地址和模型（HTTP " + status + "）");
}

function createOpenAIProvider({ fetchImpl = pinnedFetch, lookup = dns.lookup, timeoutMs = 30000 } = {}) {
  async function run({ baseUrl, preset, model, apiKey, signal, wav, language, prompt }, test) {
    const base = normalizeBaseUrl(baseUrl, preset);
    const whisper = preset === "whisper-local";
    const target = whisper
      ? base.replace(/\/v1$/, "") + (test ? "/health" : "/inference")
      : base + (test ? "/models" : "/audio/transcriptions");
    const headers = { Accept: "application/json" };
    if (apiKey) headers.Authorization = "Bearer " + apiKey;
    let body, durationMs;
    if (!test) {
      durationMs = wavDuration(wav);
      if (typeof model !== "string" || !model.trim() || (language && !["auto", "zh", "en"].includes(language)) ||
          (prompt && (typeof prompt !== "string" || prompt.length > 400))) {
        throw voiceError(400, "voice_invalid_parameters", "请检查语音模型、识别语言和术语提示");
      }
      body = new FormData();
      body.set("file", new Blob([wav], { type: "audio/wav" }), "voice.wav");
      body.set("model", model);
      if (whisper || (language && language !== "auto")) body.set("language", language || "auto");
      if (prompt) body.set("prompt", prompt);
    }
    const start = Date.now();
    const timeout = AbortSignal.timeout(test ? Math.min(timeoutMs, 10000) : timeoutMs);
    const abort = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let status, result;
    try {
      abort.throwIfAborted();
      const response = await fetchImpl(target, { method: test ? "GET" : "POST", headers, body, redirect: "manual", signal: abort }, lookup);
      status = response.status;
      if (status === 200) result = await readJson(response.body);
      else await response.body?.cancel();
      abort.throwIfAborted();
    } catch (error) {
      if (signal?.aborted) throw voiceError(499, "voice_cancelled", "语音请求已取消");
      if (timeout.aborted) throw voiceError(504, "voice_timeout", "语音接口请求超时，请稍后重试");
      if (error.code === "WEB_PRIVATE_ADDRESS_FORBIDDEN") throw invalidEndpoint();
      throw voiceError(502, "voice_unreachable", "无法连接语音接口，请检查服务地址和网络");
    }
    if (status !== 200) throw upstreamError(status);
    if (test && (whisper ? result?.status === "ok" : Array.isArray(result?.data))) {
      const latencyMs = Date.now() - start;
      return { ok: true, latencyMs, detail: (whisper ? "本机语音服务已就绪" : "模型列表接口可用，尚未发送录音") + "（" + latencyMs + " ms）" };
    }
    if (!test && typeof result?.text === "string" && !result.error &&
        !(apiKey && (result.text.includes(apiKey) || result.text.includes(encodeURIComponent(apiKey)) || model.includes(apiKey)))) {
      return { ok: true, text: result.text.trim(), durationMs, provider: "openai-compat", model };
    }
    throw voiceError(502, "voice_invalid_response", "语音接口返回格式异常或响应过大，请检查服务地址");
  }
  return { test: params => run(params, true), transcribe: params => run(params, false) };
}

module.exports = { createOpenAIProvider, normalizeBaseUrl };
