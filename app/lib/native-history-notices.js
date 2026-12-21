"use strict";

// Presentation provenance only. A historical notification never supplies user
// authorization, a live task handle, a filesystem path, or a retry action.
const clean = value => typeof value === "string" ? value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "") : "";
const STATUS = new Set(["completed", "failed", "killed", "stopped", "cancelled", "running", "pending", "paused", "blocked"]);
function bounded(value, limit) {
  const text = clean(value).trim();
  let end = Math.min(limit, text.length);
  if (end < text.length && end > 0 && /[\uD800-\uDBFF]/.test(text[end - 1])) end--;
  return text.slice(0, end);
}
function decodeText(value) {
  // No XML parser, DTD, external entities, output-file lookup or command use.
  return clean(value).replace(/&(amp|lt|gt|quot|apos);/g, (_, name) => ({ amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" })[name]);
}
function taskFields(value) {
  const text = typeof value === "string" ? value.trim() : "";
  const open = "<task-notification>", close = "</task-notification>";
  if (!text.startsWith(open) || !text.endsWith(close)) return null;
  const inner = text.slice(open.length, text.length - close.length);
  if (/<!DOCTYPE|<!ENTITY/i.test(inner)) return null;
  const fields = new Map(), children = /<([a-z][a-z0-9-]{0,39})>([^<>]*)<\/\1>/y;
  let at = 0, count = 0;
  while (at < inner.length) {
    while (at < inner.length && /\s/.test(inner[at])) at++;
    if (at === inner.length) break;
    children.lastIndex = at;
    const match = children.exec(inner);
    // Do not globally search later opening tags after a malformed child: that
    // would repeatedly rescan the same suffix on large unmatched payloads.
    if (!match || ++count > 24 || fields.has(match[1]) || /[<>]/.test(match[2])) return null;
    fields.set(match[1], decodeText(match[2])); at = children.lastIndex;
  }
  if (inner.slice(at).trim() || !fields.get("task-id")?.trim() || !fields.has("status") || !fields.has("summary")) return null;
  return fields;
}
function isExplicitClaudeHuman(row) {
  const kind = row?.origin && typeof row.origin === "object" ? row.origin.kind : null;
  // Human wins contradictory legacy flags. "user" is conservatively treated
  // as a human claim, without asserting that every native version emits it.
  return row?.type === "user" && ["human", "user"].includes(kind);
}
function classifyClaudeNotice(row, rawText) {
  if (!row || isExplicitClaudeHuman(row)) return null;
  if (row.type === "assistant" && row.isApiErrorMessage === true) {
    return { kind: "native_notice", notice: { type: "api_error", origin: "native_metadata", status: null, title: "原生 API 错误", summary: bounded(rawText, 1024), result: "", historical: true } };
  }
  if (row.type !== "user") return null;
  // Mirrors the installed Claude eOt(): stamped origin takes precedence;
  // commandMode is only its older fallback when origin is absent/null.
  const origin = row.origin ?? (row.commandMode === "task-notification" ? { kind: "task-notification" } : null);
  if (origin && typeof origin === "object" && origin.kind === "task-notification") {
    const fields = taskFields(rawText), reported = fields?.get("status")?.trim();
    return { kind: "native_notice", notice: { type: "task_notification", origin: "native_metadata", status: STATUS.has(reported) ? reported : null, title: "后台任务通知", summary: bounded(fields?.get("summary") || rawText, 1024), result: bounded(fields?.get("result"), 4096), historical: true } };
  }
  // isMeta establishes only a source-metadata record. The XML shape cannot
  // establish a task producer or truthful status; never promote its status.
  if (row.isMeta === true && taskFields(rawText)) {
    return { kind: "native_notice", notice: { type: "source_record", origin: "native_metadata", status: null, title: "来源记录", summary: "原生会话将此内容标记为元数据，通知类型尚未验证。", result: "", historical: true } };
  }
  return null;
}

module.exports = { classifyClaudeNotice, isExplicitClaudeHuman };
