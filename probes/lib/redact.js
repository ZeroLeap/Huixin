"use strict";

const SECRET_KEY = /(token|secret|password|passwd|cookie|authorization|api[_-]?key|access[_-]?key|refresh[_-]?token|set-cookie|authjson|private[_-]?key|client[_-]?secret)/i;
const SECRET_VALUE = /\b(sk-[A-Za-z0-9_\-]{8,}|xai-[A-Za-z0-9_\-]{8,}|Bearer\s+[A-Za-z0-9\-._~+/]+=*|eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/g;

const SENSITIVE_METHODS = new Set(["authenticate", "login", "logout"]);

function redactString(value) {
  if (typeof value !== "string") return value;
  let s = value;
  s = s.replace(SECRET_VALUE, "[REDACTED]");
  s = s.replace(/:\/\/([^/@\s]+):([^/@\s]+)@/g, "://$1:[REDACTED]@");
  s = s.replace(/([?&])(password|passwd|token|secret|api[_-]?key|access[_-]?token|key)=([^&#\s"]+)/gi, "$1$2=[REDACTED]");
  s = s.replace(/\b(password|passwd|secret|token|api[_-]?key|access[_-]?token)\s*[:=]\s*([^\s"'&,;]+)/gi, "$1=[REDACTED]");
  s = s.replace(/\b(Cookie|Set-Cookie)\s*[:=]\s*([^\r\n]+)/gi, "$1=[REDACTED]");
  s = s.replace(/"(password|passwd|secret|token|api[_-]?key|access[_-]?token)"\s*:\s*"[^"]*"/gi, '"$1":"[REDACTED]"');
  return s;
}

function redact(value, keyHint = "", seen = new WeakSet()) {
  if (value == null) return value;
  if (typeof value === "string") {
    if (SECRET_KEY.test(keyHint)) return "[REDACTED]";
    return redactString(value);
  }
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "bigint") return String(value);
  if (Array.isArray(value)) return value.map((item) => redact(item, keyHint, seen));
  if (typeof value === "object") {
    if (seen.has(value)) return "[REDACTED_CYCLE]";
    seen.add(value);
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      // ACP encodes process environment as [{name, value}], unlike Codex's
      // object map. Inspect the environment key before copying its value.
      if (k === "value" && typeof value.name === "string" && SECRET_KEY.test(value.name)) out[k] = "[REDACTED]";
      else if (SECRET_KEY.test(k)) out[k] = "[REDACTED]";
      else out[k] = redact(v, k, seen);
    }
    return out;
  }
  if (typeof value === "function") return undefined;
  return redactString(String(value));
}

function redactRpcMessage(message) {
  if (!message || typeof message !== "object") return redact(message);
  const copy = { ...message };
  if (copy.method && SENSITIVE_METHODS.has(copy.method)) {
    copy.params = copy.params ? { _redacted: true, keys: Object.keys(copy.params) } : copy.params;
  }
  return redact(copy);
}

function redactError(err) {
  if (!err) return null;
  const stack = err.stack ? redactString(String(err.stack)) : null;
  return {
    message: redactString(String(err.message || err)),
    stack,
  };
}

function envPresence(names) {
  const out = {};
  for (const name of names) out[name] = Boolean(process.env[name]);
  return out;
}

module.exports = {
  redact,
  redactString,
  redactRpcMessage,
  redactError,
  envPresence,
  SENSITIVE_METHODS,
};
