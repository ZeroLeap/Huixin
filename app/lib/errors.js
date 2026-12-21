"use strict";

function mediaBudgetExceeded(message) {
  return /inline media budget exceeded|request media exceeds limit/i.test(message);
}

function modelCatalogRejection(error) {
  const isRejected = value => value?.code === "model_not_found" || value?.subreason === "model_not_in_accessible_catalog";
  if (isRejected(error) || isRejected(error?.error)) return true;
  const raw = typeof error === "string" ? error : error?.message;
  if (typeof raw !== "string" || !/model_not_found|model_not_in_accessible_catalog/.test(raw)) return false;
  try {
    const body = JSON.parse(raw.replace(/^\s*(?:HTTP\s+)?\d{3}\s+/, ""));
    return isRejected(body?.error) || isRejected(body);
  } catch { return false; }
}

function classifyError(err) {
  const message = err == null ? "" : String(err.message || err);
  const status = err && err.statusCode;
  const nodeCode = err && err.code;
  const lower = message.toLowerCase();

  const IMAGE_REJECTION_CODES = {
    PI_IMAGE_UNSUPPORTED: "PI_IMAGE_UNSUPPORTED",
    IMAGE_NOT_SUPPORTED: "IMAGE_NOT_SUPPORTED",
    IMAGE_UNSUPPORTED: "IMAGE_UNSUPPORTED",
    UNSUPPORTED_IMAGE: "PI_IMAGE_UNSUPPORTED",
    VISION_NOT_SUPPORTED: "PI_IMAGE_UNSUPPORTED",
    MULTIMODAL_NOT_SUPPORTED: "PI_IMAGE_UNSUPPORTED",
    INVALID_IMAGE_INPUT: "PI_IMAGE_UNSUPPORTED",
  };
  const normalizeImageCode = (val) => {
    if (typeof val !== "string") return null;
    const key = val.trim().toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "");
    return Object.prototype.hasOwnProperty.call(IMAGE_REJECTION_CODES, key) ? IMAGE_REJECTION_CODES[key] : null;
  };
  let imageCode = normalizeImageCode(nodeCode) || normalizeImageCode(err?.errorCode) || normalizeImageCode(err?.errorInfo?.code) || normalizeImageCode(err?.error?.code);
  if (!imageCode && message) {
    for (const m of message.matchAll(/"(?:code|errorCode|error_code|type)"\s*:\s*"([^"\\]{1,120})"/gi)) {
      const mapped = normalizeImageCode(m[1]);
      if (mapped) { imageCode = mapped; break; }
    }
    if (!imageCode) {
      const tok = message.match(/\b(PI_IMAGE_UNSUPPORTED|IMAGE_NOT_SUPPORTED|IMAGE_UNSUPPORTED|UNSUPPORTED_IMAGE|VISION_NOT_SUPPORTED|MULTIMODAL_NOT_SUPPORTED|INVALID_IMAGE_INPUT)\b/i);
      if (tok) imageCode = normalizeImageCode(tok[1]);
    }
  }

  let code = "UNKNOWN";
  let action = "查看错误说明后重试";

  if (imageCode) {
    code = imageCode;
    action = "当前模型不支持图片输入；可改用支持图片的模型或移除图片后重试";
  } else if (nodeCode === "MEDIA_BUDGET_EXCEEDED" || mediaBudgetExceeded(lower)) {
    code = "MEDIA_BUDGET_EXCEEDED";
    action = "原生会话历史媒体超出单次 24MB 限制；请点击「新开会话交接」以文本摘要承接继续，或压缩历史会话";
  } else if (nodeCode === "CONTEXT_TOO_LONG" || /context.*(?:length|window|limit)|too many tokens|prompt.*too long/i.test(lower)) {
    code = "CONTEXT_TOO_LONG";
    action = "当前对话上下文超出模型上限；可点击「新开会话交接」或执行 /compact 压缩后继续";
  } else if (nodeCode === "MODEL_UNAVAILABLE" || modelCatalogRejection(err) || /无法切换到模型|不支持选择模型|当前会话未广告该模型|model .*unavail|unknown model/.test(lower)) {
    code = "MODEL_UNAVAILABLE";
    action = "刷新当前接入的模型列表，或切换拥有该模型权限的账号/可用模型后重新发送";
  } else if (nodeCode === "PI_EFFORT_UNSUPPORTED" || nodeCode === "PI_EFFORT_DEFAULT_UNKNOWN" || nodeCode === "PI_EFFORT_MISMATCH" || nodeCode === "EFFORT_UNSUPPORTED") {
    code = "EFFORT_UNSUPPORTED";
    action = "从强度菜单重新选择当前模型支持的思考强度，或改用模型默认后再发送";
  } else if (status === 409 || /进行中/.test(message)) {
    code = "BUSY";
    action = "等待当前任务结束或停止后再试";
  } else if (status === 403 || /no-model-calls|已禁用模型调用/.test(message)) {
    code = "FORBIDDEN";
    action = "关闭预览模式后再发送";
  } else if (status === 404 || /不存在/.test(message)) {
    code = "NOT_FOUND";
    action = "确认会话或附件仍存在";
  } else if (nodeCode === "UPSTREAM_UNAVAILABLE") {
    code = "UPSTREAM_UNAVAILABLE";
    action = "上游模型目录或网关临时不可用，请检查网络或代理后点击「续办」重试";
  } else if (/无法接续|thread not found|session not found/i.test(message)) {
    code = "RESUME_FAILED";
    action = /timed out|超时/i.test(message)
      ? "恢复原生会话超时，请检查网络或系统代理是否正常，可直接点击「续办」重试"
      : "确认原生会话仍存在；不要改用 latest 自动新建";
  } else if (nodeCode === "NO_AUTH_METHOD" || /未登录|authenticat(?:e|ion)|unauthenticated|no acp auth|login required|not logged in|please sign in/i.test(message)) {
    code = "AUTH";
    action = "在本机 CLI 完成登录或在账号管理中切换可用账号后重连";
  } else if (/quota|rate limit|额度不足|insufficient|resource_exhausted|429/.test(lower)) {
    code = "QUOTA";
    action = "当前账号额度不足或触发限流，可在顶部切换其他账号或稍后重试";
  } else if (nodeCode === "RUNTIME_CHILD_EXIT_UNCONFIRMED" || nodeCode === "RUNTIME_EXIT_UNCONFIRMED" || nodeCode === "RUNTIME_SESSION_CLOSE_UNCONFIRMED" || nodeCode === "RUNTIME_TERMINAL_EXIT_UNCONFIRMED") {
    code = nodeCode;
    action = "旧引擎进程或子进程清理未及时确认，请点击「续办」重试释放，或稍后重试";
  } else if (nodeCode === "EPERM" || nodeCode === "ENOENT" || /spawn |未找到 .*cli/i.test(message)) {
    code = "PROCESS";
    action = "检查 CLI 安装路径与权限后重连";
  } else if (/timed out|超时|等待时限内没有返回有效内容/.test(lower)) {
    code = "TIMEOUT";
    action = "稍后重试；已产生的改动可在交付中查看";
  } else if (/\b5(?:00|02|03|04|2\d|30)\b/.test(message) && /cloudflare|bad gateway|gateway time-?out|unknown_origin_error|service unavailable|internal server error|upstream|overloaded/i.test(lower)) {
    code = "UPSTREAM_UNAVAILABLE";
    action = "上游模型网关临时波动，可直接点击「续办」从断点继续或稍后重试";
  } else if (status === 400) {
    code = "BAD_REQUEST";
    action = "按提示修正输入后重试";
  }

  return { code, action, message };
}

module.exports = { classifyError, modelCatalogRejection, mediaBudgetExceeded };
