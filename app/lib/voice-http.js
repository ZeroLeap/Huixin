"use strict";

const { createVoiceAsr } = require("./voice-asr");
const { serveVoiceStream, rejectUpgrade } = require("./voice-stream");
const { voiceError, publicVoiceError } = require("./voice-errors");

const maxWav = 8 * 1024 * 1024;
const invalid = () => voiceError(400, "VOICE_INVALID_REQUEST", "语音请求参数无效");
const tooLarge = () => voiceError(413, "VOICE_WAV_TOO_LARGE", "单段 WAV 录音不能超过 8 MiB");
const methods = {
  config: ["GET", "PUT"], test: ["POST"], transcribe: ["POST"], "local/status": ["GET"],
  "local/install": ["POST"], "local/cancel": ["POST"], "local/start": ["POST"],
  "local/stop": ["POST"], "local/uninstall": ["POST"],
};

async function readWav(req) {
  if (!/^audio\/wav(?:\s*;|$)/i.test(req.headers["content-type"] || "")) {
    throw voiceError(415, "VOICE_WAV_REQUIRED", "请上传 audio/wav 格式的录音");
  }
  if (Number(req.headers["content-length"]) > maxWav) { req.resume(); throw tooLarge(); }
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxWav) { req.resume(); throw tooLarge(); }
    chunks.push(chunk);
  }
  if (!size) throw invalid();
  return Buffer.concat(chunks, size);
}

function createVoiceHttp({ relay, options, noModelCalls, port, isAllowedRequest, isSameOriginWrite, isLocalHostname, sendJson, readJson }) {
  let service, closed = false;
  const sockets = new Set(), requests = new Set();
  function getService() {
    if (closed || !relay?.store?.dataDir) throw voiceError(503, "VOICE_UNAVAILABLE", "语音服务不可用");
    return service ||= createVoiceAsr({ dataDir: relay.store.dataDir, assertWritable: () => relay.assertPersistenceWritable?.(), ...options });
  }
  function allowed(req, requireOrigin) {
    const actualPort = port();
    const peer = String(req.socket.remoteAddress || "").replace(/^::ffff:/, "");
    if (!actualPort || !isLocalHostname(peer) || !isAllowedRequest(req, actualPort) || !isSameOriginWrite(req)) return false;
    if (!["127.0.0.1", "localhost", "[::1]"].some(name => req.headers.host === name + ":" + actualPort)) return false;
    return !requireOrigin || req.headers.origin === "http://" + req.headers.host;
  }
  async function dispatch(req, url, signal) {
    const route = url.pathname.slice("/api/voice/".length);
    if (!allowed(req, req.method !== "GET")) throw voiceError(403, "SAME_ORIGIN_REQUIRED", "语音功能仅允许本机同源页面访问");
    if (!Object.hasOwn(methods, route)) throw voiceError(404, "VOICE_NOT_FOUND", "未知语音接口");
    if (!methods[route].includes(req.method)) throw voiceError(405, "VOICE_INVALID_METHOD", "请求方法无效");
    if ((noModelCalls || relay.noModelCalls) && ["transcribe", "test", "local/start"].includes(route)) {
      throw voiceError(403, "VOICE_MODEL_DISABLED", "已禁用模型调用（--no-model-calls）");
    }
    if (route === "transcribe") {
      if (url.searchParams.size > 1 || (url.searchParams.size && !url.searchParams.has("language"))) throw invalid();
      const language = url.searchParams.get("language");
      if (language !== null && !["auto", "zh", "en"].includes(language)) throw invalid();
      let prompt;
      try {
        if (req.headers["x-voice-prompt"] !== undefined) prompt = decodeURIComponent(req.headers["x-voice-prompt"]);
      } catch { throw invalid(); }
      if (prompt && (prompt.length > 400 || /[\x00-\x1f]/.test(prompt))) throw invalid();
      return getService().transcribe({ signal, language, prompt, destinationId: req.headers["x-voice-destination"], wav: await readWav(req) });
    }
    if (url.search) throw invalid();
    const voice = getService();
    if (req.method === "GET") {
      const snapshot = voice.snapshot();
      return route === "config" ? snapshot : { ok: true, localStatus: snapshot.localStatus };
    }
    if (!/^application\/json(?:\s*;|$)/i.test(req.headers["content-type"] || "")) {
      throw voiceError(415, "VOICE_JSON_REQUIRED", "语音设置需要 application/json 请求");
    }
    let body;
    try { body = await readJson(req, route === "config" ? 32 * 1024 : 1024); }
    catch (error) {
      if (error.statusCode === 413) throw voiceError(413, "VOICE_BODY_TOO_LARGE", "语音配置过大");
      throw invalid();
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) throw invalid();
    if (route === "config") return voice.saveConfig(body);
    if (route === "test") {
      if (Object.keys(body).length) throw invalid();
      return voice.test(signal);
    }
    return voice.localAction(route.slice("local/".length), body);
  }
  return {
    async handle(req, res, url) {
      const controller = new AbortController();
      requests.add(controller);
      const abort = () => controller.abort();
      res.once("close", abort);
      try {
        const result = await dispatch(req, url, controller.signal);
        if (!res.destroyed) sendJson(res, 200, result);
      } catch (cause) {
        if (res.destroyed) return;
        if (/^STORE_/.test(cause?.code)) throw cause;
        const error = publicVoiceError(cause);
        sendJson(res, error.statusCode, { ok: false, code: error.code, error: error.message });
      } finally {
        requests.delete(controller);
        res.off("close", abort);
      }
    },
    upgrade(req, socket, head) {
      socket.on("error", () => socket.destroy());
      if (req.url !== "/api/voice/stream") return rejectUpgrade(socket, 404);
      if (!allowed(req, true) || noModelCalls || relay?.noModelCalls) return rejectUpgrade(socket, 403);
      if (closed || !relay?.store?.dataDir) return rejectUpgrade(socket, 503);
      serveVoiceStream(req, socket, head, getService(), sockets).catch(() => socket.destroy());
    },
    async close() {
      closed = true;
      for (const socket of sockets) socket.destroy();
      for (const controller of requests) controller.abort();
      await service?.close();
    },
    get active() { return !!service; },
  };
}

module.exports = { createVoiceHttp };
