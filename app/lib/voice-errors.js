"use strict";

// Only explicitly public diagnostics may cross the voice HTTP/WS boundary.
class VoiceError extends Error {
  constructor(statusCode, code, message) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

function voiceError(statusCode, code, message) {
  return new VoiceError(statusCode, code, message);
}

function publicVoiceError(error) {
  return error instanceof VoiceError ? error :
    voiceError(500, "VOICE_FAILED", "语音服务操作失败，请检查本地插件或语音配置");
}

module.exports = { voiceError, publicVoiceError };
