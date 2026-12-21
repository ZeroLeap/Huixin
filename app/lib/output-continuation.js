"use strict";

const reasons = new Set(["continuing", "completed", "limit", "no_text", "no_progress", "tool_call", "pending_tools", "cancelled", "new_input", "unsupported", "disabled", "error"]);
// Host diagnostics only; never project custom message contents or SDK history.
function outputContinuation(value) {
  if (!value || typeof value !== "object" || !Number.isInteger(value.attempts) || !Number.isInteger(value.maxAttempts)
    || value.maxAttempts < 0 || value.maxAttempts > 3 || value.attempts < 0 || value.attempts > value.maxAttempts || typeof value.active !== "boolean") return null;
  return { attempts: value.attempts, maxAttempts: value.maxAttempts, active: value.active,
    ...(reasons.has(value.reason) ? { reason: value.reason } : {}) };
}

module.exports = { outputContinuation };
