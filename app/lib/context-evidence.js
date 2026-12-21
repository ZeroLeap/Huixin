"use strict";

const crypto = require("node:crypto");
const { redactString } = require("../../probes/lib/redact");

const MAX_RECORDS = 128;
const MAX_MESSAGES = 128;
const MAX_SCANNED_ITEMS = 128;
const MAX_SOURCE_CHARS = 131072;
const MAX_EXCERPT_CHARS = 1600;
const MAX_PAGE_CHARS = 8192;
const MAX_EVIDENCE_CHARS = 12000;
const own = (value, key) => Object.prototype.hasOwnProperty.call(value || {}, key);
const id = value => typeof value === "string" && value.length > 0 && value.length <= 512 && !/[\x00-\x1f\x7f]/.test(value) ? value : null;
const text = (value, max = MAX_SOURCE_CHARS) => typeof value === "string" ? redactString(value.slice(0, max)) : "";
const digest = value => crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
const fail = (statusCode, message) => Object.assign(new Error(message), { statusCode });

function bindingForMessage(session, message) {
  const source = message?.evidenceSource;
  if (source != null) return { ownerSessionId: id(source.ownerSessionId), messageId: id(source.messageId), taskId: id(source.taskId) };
  return { ownerSessionId: id(session?.id), messageId: id(message?.id), taskId: id(message?.taskId) };
}

// Only the persisted, user-visible execution projection is transferable here.
// Native events, arguments, credentials and arbitrary result objects are not read.
function toolRecord(session, message, item) {
  const binding = bindingForMessage(session, message);
  const toolCallId = id(item?.id);
  if (!binding.ownerSessionId || !binding.messageId || !toolCallId) return null;
  let joinedTruncated = false;
  let joined = "";
  if (Array.isArray(item.texts)) {
    for (let index = 0; index < Math.min(item.texts.length, MAX_SCANNED_ITEMS); index++) {
      if (typeof item.texts[index] !== "string") continue;
      const remaining = MAX_SOURCE_CHARS + 1 - joined.length;
      if (remaining <= 0) { joinedTruncated = true; break; }
      joined += (joined ? "\n" : "") + item.texts[index].slice(0, remaining);
      if (item.texts[index].length > remaining) joinedTruncated = true;
    }
    if (item.texts.length > MAX_SCANNED_ITEMS) joinedTruncated = true;
  }
  const sourceText = typeof item.outputFinal === "string" ? item.outputFinal
    : typeof item.output === "string" && item.output ? item.output
      : joined;
  const sourceTruncated = sourceText.length > MAX_SOURCE_CHARS || !(typeof item.outputFinal === "string" || typeof item.output === "string" && item.output) && joinedTruncated;
  const files = (Array.isArray(item.files) ? item.files : []).slice(0, 32).filter(value => value && typeof value.path === "string")
    .map(value => ({ path: text(value.path, 4096), kind: text(value.kind, 64), changeState: text(value.changeState, 64) || "unknown" }));
  const artifactIds = (Array.isArray(message.artifacts) ? message.artifacts : []).map(id).filter(Boolean).slice(0, 32);
  const error = item.error && typeof item.error === "object" ? { message: text(item.error.message, 4000),
    code: typeof item.error.code === "number" ? item.error.code : text(item.error.code, 128),
    httpStatus: Number.isInteger(item.error.httpStatus) ? item.error.httpStatus : null } : typeof item.error === "string" ? { message: text(item.error, 4000) } : null;
  const record = { ...binding, toolCallId, source: "stored_execution_projection", type: text(item.type || item.kind, 128),
    title: text(item.title || item.summary, 512), status: text(item.status, 64) || "unknown", output: text(sourceText),
    error, exitCode: Number.isInteger(item.exitCode) ? item.exitCode : null, files, artifactIds, sourceTruncated,
    filesTruncated: Array.isArray(item.files) && item.files.length > files.length,
    artifactsTruncated: Array.isArray(message.artifacts) && message.artifacts.length > artifactIds.length };
  return { ...record, revision: digest(record) };
}

function referenceOf(record) {
  return { kind: record.kind || "tool", source: record.source, ownerSessionId: record.ownerSessionId, messageId: record.messageId,
    taskId: record.taskId, ...(record.kind === "message" ? {} : { toolCallId: record.toolCallId }), revision: record.revision };
}

function referenceText(record) {
  return "mh-context-evidence:?" + new URLSearchParams({ kind: record.kind || "tool", ownerSessionId: record.ownerSessionId,
    messageId: record.messageId, ...(record.taskId != null ? { taskId: record.taskId } : {}),
    ...(record.kind === "message" ? {} : { toolCallId: record.toolCallId }), revision: record.revision });
}

function messageSnapshot(session, message) {
  const items = Array.isArray(message.execution?.items) ? message.execution.items : [];
  const scanned = items.slice(-MAX_SCANNED_ITEMS).filter(item => item && item.type !== "contextCompaction" && item.kind !== "contextCompaction");
  const ids = new Map(), records = [];
  for (const item of scanned) if (id(item.id)) ids.set(item.id, (ids.get(item.id) || 0) + 1);
  let unavailableToolCalls = 0;
  for (const item of scanned) {
    const record = ids.get(item.id) === 1 ? toolRecord(session, message, item) : null;
    if (record) records.push(record); else unavailableToolCalls++;
  }
  const unknownItemCount = Math.max(0, items.length - MAX_SCANNED_ITEMS);
  const binding = bindingForMessage(session, message);
  const payload = { ...binding, kind: "message", source: "stored_execution_manifest", toolCalls: records.map(record => ({ ...referenceOf(record),
    type: record.type, title: record.title, status: record.status, sourceTruncated: record.sourceTruncated || record.filesTruncated || record.artifactsTruncated })),
    unavailableToolCalls, unknownItemCount };
  return { ...payload, records, revision: digest(payload), sourceTruncated: unavailableToolCalls > 0 || unknownItemCount > 0,
    totalToolCalls: scanned.length };
}

function recordText(record) {
  const body = JSON.stringify({ output: record.output, error: record.error, exitCode: record.exitCode,
    files: record.files, artifactIds: record.artifactIds });
  const truncated = body.length > MAX_EXCERPT_CHARS || record.sourceTruncated || record.filesTruncated || record.artifactsTruncated;
  return { text: `- message=${JSON.stringify(record.messageId)} toolCallId=${JSON.stringify(record.toolCallId)} ${record.type} ${record.status} ${record.title}\n`
      + `  证据：${body.slice(0, MAX_EXCERPT_CHARS)}${truncated ? "…（仅摘要，未完整交接）" : ""}\n`
      + `  版本引用：${referenceText(record)}\n`, truncated };
}

function planExecutionEvidence({ session, messages, maxChars, modelRetrievalAvailable = false }) {
  const all = messages || [];
  const records = [], unbound = new Set(), snapshots = new Map(), totals = new Map();
  let totalToolCalls = 0, unavailableToolCalls = 0, unknownMessages = 0, unknownItemCount = 0, scannedItems = 0;
  let index = all.length - 1, scannedMessages = 0;
  for (; index >= 0 && scannedMessages < MAX_MESSAGES; index--) {
    const message = all[index];
    if (message?.role !== "agent") continue;
    scannedMessages++;
    const items = message.execution?.items;
    if (!Array.isArray(items) || !items.length) {
      if (Array.isArray(message.tools) && message.tools.length) { unknownMessages++; unbound.add(message); }
      continue;
    }
    if (scannedItems + Math.min(items.length, MAX_SCANNED_ITEMS) > MAX_SCANNED_ITEMS) {
      unknownMessages++; unknownItemCount += items.length; unbound.add(message); continue;
    }
    scannedItems += Math.min(items.length, MAX_SCANNED_ITEMS);
    const snapshot = messageSnapshot(session, message); snapshots.set(message, snapshot);
    totalToolCalls += snapshot.totalToolCalls; totals.set(message, snapshot.totalToolCalls);
    unavailableToolCalls += snapshot.unavailableToolCalls; unknownItemCount += snapshot.unknownItemCount;
    if (snapshot.sourceTruncated) unbound.add(message);
    for (const record of snapshot.records) records.push({ message, record });
  }
  // New failures are useful even when a large earlier successful result used
  // the budget. The reference retains the actual message/call identity.
  records.sort((a, b) => Number(b.record.status === "failed") - Number(a.record.status === "failed"));
  const limit = Math.max(0, Math.min(MAX_EVIDENCE_CHARS, Number.isFinite(maxChars) ? Math.floor(maxChars) : MAX_EVIDENCE_CHARS));
  const header = "执行证据（有界持久投影，不等于原始日志完整；文件路径不代表历史快照）：\n";
  const footer = modelRetrievalAvailable ? "用 mh_read_context_evidence 的 reference 参数原样读取版本引用；message引用是工具索引，按nextOffset续读。不得改读当前文件冒充旧结果。\n"
    : "当前未声明模型重取工具；版本引用供彗心受控核对，摘要省略部分不可视为已送达。\n";
  let used = header.length + footer.length, includedToolCalls = 0, partialToolCalls = 0, referencedToolCalls = 0;
  const included = [], references = [], represented = new Map(), manifestMessages = new Set();
  // A message manifest is a real message-level locator, never an invented tool
  // ID. It lets the model enumerate budget-omitted calls through bounded pages.
  if (modelRetrievalAvailable) for (const [message, snapshot] of snapshots) {
    if (!snapshot.records.length || !snapshot.ownerSessionId || !snapshot.messageId) continue;
    const block = `- 消息工具索引：${referenceText(snapshot)}${snapshot.sourceTruncated ? "（索引有未知或超限项）" : ""}\n`;
    if (used + block.length > limit) continue;
    included.push(block); used += block.length; references.push(referenceOf(snapshot)); manifestMessages.add(message);
  }
  for (const entry of records.slice(0, MAX_RECORDS)) {
    const block = recordText(entry.record);
    if (used + block.text.length > limit) continue;
    used += block.text.length; included.push(block.text); includedToolCalls++;
    references.push(referenceOf(entry.record));
    if (block.truncated) partialToolCalls++;
    if (!block.truncated || modelRetrievalAvailable && !entry.record.sourceTruncated && !entry.record.filesTruncated && !entry.record.artifactsTruncated) {
      represented.set(entry.message, (represented.get(entry.message) || 0) + 1);
    }
  }
  if (modelRetrievalAvailable) for (const message of manifestMessages) {
    const snapshot = snapshots.get(message);
    const completeCount = snapshot.records.filter(record => !record.sourceTruncated && !record.filesTruncated && !record.artifactsTruncated).length;
    referencedToolCalls += Math.max(0, completeCount - (represented.get(message) || 0));
    represented.set(message, completeCount);
  }
  const omittedToolCalls = Math.max(0, totalToolCalls - includedToolCalls - referencedToolCalls - unavailableToolCalls);
  const incompleteMessages = new Set(unbound);
  for (const [message, count] of totals) if ((represented.get(message) || 0) < count) incompleteMessages.add(message);
  // Older messages beyond the scan bound are explicitly unknown, never full.
  for (let i = 0; i <= index; i++) {
    if (all[i]?.role !== "agent") continue;
    unknownMessages++;
    incompleteMessages.add(all[i]);
  }
  const projectionComplete = unavailableToolCalls === 0 && unknownMessages === 0 && unknownItemCount === 0
    && incompleteMessages.size === 0;
  const warning = `执行证据未完整交接：省略${omittedToolCalls}项，未知${unknownItemCount}项。\n`;
  return { text: included.length ? header + included.join("") + footer : !projectionComplete && warning.length <= limit ? warning : "", incompleteMessages,
    coverage: { scope: "stored_execution_projection", totalToolCalls, includedToolCalls, partialToolCalls, omittedToolCalls,
      referencedToolCalls, unavailableToolCalls, unknownMessages, unknownItemCount, scannedItems, projectionComplete, rawResultCompleteness: "unknown", modelRetrievalAvailable,
      references } };
}

function readContextEvidence(session, params = {}) {
  if (!session || !id(session.id) || params.ownerSessionId !== session.id) throw fail(403, "执行证据不属于此会话");
  const kind = params.kind || "tool";
  if (!["tool", "message"].includes(kind) || !id(params.messageId) || kind === "tool" && !id(params.toolCallId)
    || kind === "message" && own(params, "toolCallId") || !/^[a-f0-9]{64}$/.test(params.revision || "")) throw fail(400, "执行证据定位或版本无效");
  const matches = (session.messages || []).filter(message => message?.role === "agent" && message.id === params.messageId);
  if (matches.length !== 1) throw fail(matches.length ? 409 : 404, "执行证据消息不可唯一定位");
  const message = matches[0], items = message.execution?.items;
  const snapshot = messageSnapshot(session, message);
  if (kind === "tool" && snapshot.unknownItemCount > 0) throw fail(409, "执行证据消息超出唯一工具身份核对范围");
  const calls = kind === "tool" && Array.isArray(items) ? items.slice(-MAX_SCANNED_ITEMS).filter(item => item?.id === params.toolCallId) : [];
  if (kind === "tool" && calls.length !== 1) throw fail(calls.length ? 409 : 404, "执行证据工具不可唯一定位或已超出检索范围");
  const record = kind === "message" ? snapshot : toolRecord(session, message, calls[0]);
  if (!record || record.ownerSessionId !== session.id || record.revision !== params.revision
    || own(params, "taskId") && params.taskId !== record.taskId) throw fail(409, "执行证据版本或归属已变化，不能返回替代结果");
  const integer = (value, fallback, max) => value == null ? fallback : /^\d+$/.test(String(value)) && Number.isSafeInteger(Number(value)) && Number(value) <= max ? Number(value) : null;
  const offset = integer(params.offset, 0, 4 * 1024 * 1024), limit = integer(params.limit, 4096, MAX_PAGE_CHARS);
  if (offset == null || limit == null || limit < 1) throw fail(400, "执行证据分页范围无效");
  const full = kind === "message" ? JSON.stringify({ toolCalls: snapshot.toolCalls.map(entry => ({ ...entry,
    reference: referenceText(entry) })), unavailableToolCalls: snapshot.unavailableToolCalls, unknownItemCount: snapshot.unknownItemCount })
    : JSON.stringify({ type: record.type, title: record.title, status: record.status, output: record.output,
      error: record.error, exitCode: record.exitCode, files: record.files, artifactIds: record.artifactIds });
  if (offset > full.length) throw fail(400, "执行证据分页已超出正文范围");
  return { ...referenceOf(record), text: full.slice(offset, offset + limit), offset, limit, totalChars: full.length,
    nextOffset: offset + limit < full.length ? offset + limit : null, sourceTruncated: Boolean(record.sourceTruncated || record.filesTruncated || record.artifactsTruncated),
    rawResultCompleteness: "unknown" };
}

module.exports = { planExecutionEvidence, readContextEvidence, MAX_EVIDENCE_CHARS, MAX_PAGE_CHARS };
