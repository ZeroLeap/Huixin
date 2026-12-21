"use strict";
const CATEGORIES = new Set(["unknown", "transient", "rate_limit", "authentication", "invalid_request", "unsupported_image", "content_filter", "cancelled", "transport", "timeout", "runtime"]);
const PHASES = new Set(["request", "response_headers", "response_body", "sdk_completion", "turn"]);
const ABORT_SOURCES = new Set(["user", "host_stop", "host_shutdown", "sdk", "recovery_budget", "response_no_content", "turn_timeout", "network", "unknown"]);
const STREAM_STATES = new Set(["not_started", "reading", "ended", "interrupted", "cancelled"]);
// Diagnostics cross process/UI boundaries. Never copy headers, causes or provider payloads.
function normalizeErrorInfo(source, defaults = {}) {
  const value = source?.errorInfo || source || {};
  const pick = key => value[key] === undefined ? defaults[key] : value[key];
  const status = pick("httpStatus"), retryAt = pick("retryAt"), attempts = pick("attempts");
  return { category: CATEGORIES.has(pick("category")) ? pick("category") : "unknown",
    httpStatus: Number.isInteger(status) && status >= 100 && status <= 599 ? status : null,
    retryable: typeof pick("retryable") === "boolean" ? pick("retryable") : null,
    retryAt: typeof retryAt === "string" && Number.isFinite(Date.parse(retryAt)) ? new Date(retryAt).toISOString() : null,
    attempts: Number.isSafeInteger(attempts) && attempts >= 0 ? attempts : null,
    executionEnded: typeof pick("executionEnded") === "boolean" ? pick("executionEnded") : null,
    ...(PHASES.has(pick("phase")) ? { phase: pick("phase") } : {}),
    ...(ABORT_SOURCES.has(pick("abortSource")) ? { abortSource: pick("abortSource") } : {}),
    ...(STREAM_STATES.has(pick("streamState")) ? { streamState: pick("streamState") } : {}),
    ...(Number.isSafeInteger(pick("retries")) && pick("retries") >= 0 ? { retries: pick("retries") } : {}) };
}
module.exports = { normalizeErrorInfo };
