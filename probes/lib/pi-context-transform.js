"use strict";

const crypto = require("node:crypto");
const { isStableProjectionPolicy } = require("./pi-tool-evidence");

const RECENT_USER_TURNS = 3;
const DEFAULT_TOOL_HISTORY_BUDGET_TOKENS = 28000;
const DEFAULT_KEEP_RECENT_TOOL_TOKENS = 10000;
const MIN_RECENT_COMPLETE_CYCLES = 2;
const supported = new Set(["mh_read_file", "mh_read_files", "mh_run_command", "mh_read_tool_result"]);
const sourcePath = value => typeof value === "string" && value.length > 0 && value.length <= 4096 && !value.includes("\0") ? JSON.stringify(value) : "";
const sha256Text = value => crypto.createHash("sha256").update(String(value || "")).digest("hex");

function unicodeHead(value, count) {
  const out = value.slice(0, count);
  return /[\uD800-\uDBFF]$/.test(out) ? out.slice(0, -1) : out;
}
function unicodeTail(value, count) {
  const out = value.slice(-count);
  return /^[\uDC00-\uDFFF]/.test(out) ? out.slice(1) : out;
}
function stablePreview(message, evidence) {
  const content = message.content.map(part => part.text).join("\n"), maxChars = evidence.projectionPolicy.maxChars;
  if (content.length <= maxChars) return message;
  const offset = message.toolName === "mh_read_tool_result" && Number.isSafeInteger(message.details?.offset) && message.details.offset >= 0 ? message.details.offset : 0;
  const header = `[${message.toolName} stable-v1 固定首尾预览，不是全文；不可变原始工具回执 reference=${JSON.stringify(evidence.reference)} contentHash=${evidence.contentHash}。`
    + `用 mh_read_tool_result({reference,offset:${offset},limit:8192}) 分页检索同一版本；不要重读可变路径代替旧证据。]\n`;
  const divider = "\n[…中间内容保留在不可变回执中，此处未重发…]\n";
  const budget = Math.max(0, maxChars - header.length - divider.length), head = Math.ceil(budget / 2), tail = Math.floor(budget / 2);
  return { ...message, content: [{ type: "text", text: header + unicodeHead(content, head) + divider + unicodeTail(content, tail) }] };
}

function isValidEvidence(message, ownerSessionId) {
  const evidence = message?.details?.toolEvidence;
  return Boolean(typeof ownerSessionId === "string" && evidence?.ownerSessionId === ownerSessionId && evidence.recoverable === true
    && /^ev_[a-f0-9]{64}$/.test(evidence.reference || "") && /^[a-f0-9]{64}$/.test(evidence.contentHash || "")
    && (message.toolName === "mh_read_tool_result" || evidence.toolCallId === message.toolCallId && evidence.toolName === message.toolName));
}

function consolidatedPointer(message, evidence, dedupeInfo) {
  const offset = message.toolName === "mh_read_tool_result" && Number.isSafeInteger(message.details?.offset) && message.details.offset >= 0 ? message.details.offset : 0;
  const text = dedupeInfo && dedupeInfo.canonicalReference
    ? `[${message.toolName} 阶段整理：与前序读取内容版本完全一致 contentHash=${evidence.contentHash}；不可变回执 reference=${JSON.stringify(evidence.reference)}（同版本首条=${JSON.stringify(dedupeInfo.canonicalReference)}）。如需分页核对原文请调用 mh_read_tool_result({reference:${JSON.stringify(evidence.reference)},offset:${offset},limit:8192})。]`
    : `[${message.toolName} 阶段预算整理已归档；不可变原始工具回执 reference=${JSON.stringify(evidence.reference)} contentHash=${evidence.contentHash}。如需分页检索原文请调用 mh_read_tool_result({reference:${JSON.stringify(evidence.reference)},offset:${offset},limit:8192})；不要重读可变路径代替历史证据。]`;
  const existing = message.content.length === 1 && message.content[0]?.type === "text" ? message.content[0].text : null;
  if (existing === text) return message;
  if (JSON.stringify(message.content).length <= text.length) return message;
  return { ...message, content: [{ type: "text", text }] };
}

function estimateToolMessageTokens(message) {
  if (!Array.isArray(message?.content)) return 0;
  let chars = 0;
  for (const part of message.content) {
    if (part?.type === "text" && typeof part.text === "string") chars += part.text.length;
  }
  return Math.ceil(chars / 4);
}

// Batch consolidation at budget/stage boundaries: operates strictly on complete
// assistant(toolCall) -> toolResult cycles so pairing is never broken, keeps
// unresolved errors and recent cycles intact, and freezes consolidated IDs so
// subsequent turns preserve byte-identical KV-cache prefixes until the next boundary.
function planToolCycleConsolidation(messages, {
  ownerSessionId = null,
  existingConsolidatedCallIds = null,
  existingDedupedReadMap = null,
  toolHistoryBudgetTokens = DEFAULT_TOOL_HISTORY_BUDGET_TOKENS,
  keepRecentToolTokens = DEFAULT_KEEP_RECENT_TOOL_TOKENS,
} = {}) {
  const consolidated = new Set(existingConsolidatedCallIds || []);
  const deduped = new Map(existingDedupedReadMap || []);
  if (!Array.isArray(messages) || !messages.length || typeof ownerSessionId !== "string") {
    return { triggered: false, newlyConsolidatedCount: 0, consolidatedCallIds: consolidated, dedupedReadMap: deduped, activeToolTokens: 0 };
  }
  const resultsByCallId = new Map();
  const succeededCommands = new Set();
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (msg?.role === "toolResult" && typeof msg.toolCallId === "string") {
      resultsByCallId.set(msg.toolCallId, { msg, index: i });
    }
  }
  const cycles = [];
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (msg?.role !== "assistant" || !Array.isArray(msg.content)) continue;
    const toolCalls = msg.content.filter(part => part?.type === "toolCall" && typeof part.id === "string");
    if (!toolCalls.length) continue;
    const complete = toolCalls.every(tc => resultsByCallId.has(tc.id));
    if (!complete) continue; // Unclosed tool call cycle: never touch!
    const entries = toolCalls.map(tc => ({ call: tc, ...resultsByCallId.get(tc.id) }));
    for (const entry of entries) {
      if (entry.msg.toolName === "mh_run_command" && !entry.msg.isError && (entry.msg.details?.exitCode == null || entry.msg.details?.exitCode === 0)) {
        const cmd = typeof entry.call.arguments?.command === "string" ? entry.call.arguments.command.trim() : "";
        if (cmd) succeededCommands.add(`${cmd}@${i}`);
      }
    }
    cycles.push({ assistantIndex: i, entries });
  }

  // Measure active unconsolidated tool-result tokens (after stable-v1 16KB cap)
  let activeToolTokens = 0;
  for (const cycle of cycles) {
    for (const { msg } of cycle.entries) {
      if (!supported.has(msg.toolName) || msg.isError) continue;
      if (!Array.isArray(msg.content) || msg.content.some(p => p?.type !== "text" || typeof p.text !== "string")) continue;
      if (consolidated.has(msg.toolCallId)) {
        activeToolTokens += 60;
      } else {
        const valid = isValidEvidence(msg, ownerSessionId);
        const rawTokens = estimateToolMessageTokens(msg);
        activeToolTokens += valid && isStableProjectionPolicy(msg.details?.toolEvidence?.projectionPolicy)
          ? Math.min(rawTokens, Math.ceil(msg.details.toolEvidence.projectionPolicy.maxChars / 4))
          : rawTokens;
      }
    }
  }

  const effectiveBudget = Math.max(2048, Math.floor(toolHistoryBudgetTokens));
  const effectiveKeep = Math.min(Math.max(512, Math.floor(keepRecentToolTokens)), Math.floor(effectiveBudget * 0.75));
  if (activeToolTokens <= effectiveBudget) {
    return { triggered: false, newlyConsolidatedCount: 0, consolidatedCallIds: consolidated, dedupedReadMap: deduped, activeToolTokens };
  }

  // Determine protected recent complete cycles from the tail
  const protectedCycleIndices = new Set();
  let keptRecentTokens = 0;
  for (let c = cycles.length - 1; c >= 0; c--) {
    let cycleTokens = 0;
    for (const { msg } of cycles[c].entries) {
      if (!supported.has(msg.toolName) || consolidated.has(msg.toolCallId)) continue;
      const valid = isValidEvidence(msg, ownerSessionId);
      const rawTokens = estimateToolMessageTokens(msg);
      cycleTokens += valid && isStableProjectionPolicy(msg.details?.toolEvidence?.projectionPolicy)
        ? Math.min(rawTokens, Math.ceil(msg.details.toolEvidence.projectionPolicy.maxChars / 4))
        : rawTokens;
    }
    if (protectedCycleIndices.size < MIN_RECENT_COMPLETE_CYCLES || keptRecentTokens + cycleTokens <= effectiveKeep) {
      protectedCycleIndices.add(c);
      keptRecentTokens += cycleTokens;
    } else {
      break;
    }
  }

  // Track first seen contentHash across read tools for content-version deduplication
  const firstReadByContentHash = new Map();
  let newlyConsolidatedCount = 0;
  for (let c = 0; c < cycles.length; c++) {
    const isProtected = protectedCycleIndices.has(c);
    for (const { call, msg } of cycles[c].entries) {
      if (!supported.has(msg.toolName) || msg.isError) continue;
      if (!Array.isArray(msg.content) || msg.content.some(p => p?.type !== "text" || typeof p.text !== "string")) continue;
      if (!isValidEvidence(msg, ownerSessionId)) continue;
      const evidence = msg.details.toolEvidence;
      // Preserve unresolved non-zero exitCode command outputs unless the exact command later succeeded
      if (msg.toolName === "mh_run_command" && msg.details?.exitCode != null && msg.details.exitCode !== 0) {
        const cmd = typeof call.arguments?.command === "string" ? call.arguments.command.trim() : "";
        const resolvedLater = cmd && [...succeededCommands].some(entry => {
          const at = Number(entry.slice(entry.lastIndexOf("@") + 1));
          return entry.startsWith(`${cmd}@`) && at > cycles[c].assistantIndex;
        });
        if (!resolvedLater) continue;
      }
      if ((msg.toolName === "mh_read_file" || msg.toolName === "mh_read_files") && evidence.contentHash) {
        const priorRef = firstReadByContentHash.get(evidence.contentHash);
        if (!priorRef) {
          firstReadByContentHash.set(evidence.contentHash, evidence.reference);
        } else if (priorRef !== evidence.reference && !deduped.has(msg.toolCallId)) {
          deduped.set(msg.toolCallId, { canonicalReference: priorRef, contentHash: evidence.contentHash });
        }
      }
      // Consolidate older unprotected cycles AND duplicate identical-version reads
      const isDuplicateRead = deduped.has(msg.toolCallId);
      if ((!isProtected || isDuplicateRead) && !consolidated.has(msg.toolCallId)) {
        if (estimateToolMessageTokens(msg) > 80) {
          consolidated.add(msg.toolCallId);
          newlyConsolidatedCount++;
        }
      }
    }
  }

  return {
    triggered: newlyConsolidatedCount > 0,
    newlyConsolidatedCount,
    consolidatedCallIds: consolidated,
    dedupedReadMap: deduped,
    activeToolTokensBefore: activeToolTokens,
  };
}

// Request-only copies: tool identity and original session records stay intact.
function compactOldToolResults(messages, estimateTokens, {
  ownerSessionId = null,
  consolidatedCallIds = null,
  dedupedReadMap = null,
  archivedImageLookup = null,
} = {}) {
  let remaining = RECENT_USER_TURNS, cutoff = 0;
  for (let index = messages.length - 1; index >= 0; index--) {
    if (messages[index]?.role === "user" && --remaining === 0) { cutoff = index; break; }
  }
  const calls = new Map();
  let changed = false;
  const projected = messages.map((message, index) => {
    if (message.role === "assistant") {
      for (const part of message.content || []) if (part.type === "toolCall") calls.set(part.id, part);
    }
    if (message.role === "user" && archivedImageLookup instanceof Map && archivedImageLookup.size > 0 && Array.isArray(message.content)) {
      let userChanged = false;
      const nextParts = message.content.map(part => {
        if (part?.type !== "image" || typeof part.data !== "string") return part;
        const digest = sha256Text(part.data);
        const archived = archivedImageLookup.get(digest);
        if (!archived) return part;
        userChanged = true;
        return {
          type: "text",
          text: `[历史参考图已归档出当前请求窗口：attachmentId=${JSON.stringify(archived.attachmentId)}${archived.name ? ` name=${JSON.stringify(archived.name)}` : ""}；原文件与界面预览仍完好保存，若本步需要核对图像细节请调用 mh_view_attachment({"attachmentId":${JSON.stringify(archived.attachmentId)}})]`,
        };
      });
      if (userChanged) {
        changed = true;
        return { ...message, content: nextParts };
      }
      return message;
    }
    if (message.role !== "toolResult" || !supported.has(message.toolName) || message.isError) return message;
    // Do not turn images or unknown tool-result structures into a text-only
    // placeholder. The native context compactor retains its existing budget.
    if (!Array.isArray(message.content) || message.content.some(part => part?.type !== "text" || typeof part.text !== "string")) return message;
    const call = calls.get(message.toolCallId);
    const evidence = message.details?.toolEvidence;
    const validEvidence = isValidEvidence(message, ownerSessionId);
    if (validEvidence && consolidatedCallIds instanceof Set && consolidatedCallIds.has(message.toolCallId)) {
      const folded = consolidatedPointer(message, evidence, dedupedReadMap instanceof Map ? dedupedReadMap.get(message.toolCallId) : null);
      if (folded !== message) changed = true;
      return folded;
    }
    if (validEvidence && isStableProjectionPolicy(evidence.projectionPolicy)) {
      const stable = stablePreview(message, evidence); if (stable !== message) changed = true; return stable;
    }
    if (!cutoff || index >= cutoff) return message;
    // A project path or current log file is not an immutable result version.
    // Legacy records keep their identity but explicitly lack model retrieval.
    const source = message.toolName === "mh_read_file" ? sourcePath(call?.arguments?.path) : sourcePath(message.details?.outputPath);
    if (!source && !validEvidence && !evidence) return message;
    let tokens;
    try { tokens = estimateTokens?.(message); } catch { /* The placeholder can still state its source without a count. */ }
    const count = Number.isSafeInteger(tokens) && tokens >= 0 ? `约 ${tokens} tokens` : "旧工具内容";
    const text = validEvidence
      ? `[${message.toolName} 已省略${count}；不可变原始工具回执 reference=${JSON.stringify(evidence.reference)} contentHash=${evidence.contentHash}。用 mh_read_tool_result({reference,offset:0,limit:8192}) 有界检索同一版本；检索时验证可用性和完整性，不要重读可变路径代替旧证据。]`
      : `[${message.toolName}${source ? ` path=${source}` : ""} 已省略${count}；原版本未保留可检索的不可变引用，模型不可恢复该版本。当前文件或日志路径不能替代旧结果；不要猜测旧值。]`;
    if (JSON.stringify(message.content).length <= text.length) return message;
    changed = true; return { ...message, content: [{ type: "text", text }] };
  });
  return changed ? projected : messages;
}

module.exports = {
  compactOldToolResults,
  planToolCycleConsolidation,
  RECENT_USER_TURNS,
  DEFAULT_TOOL_HISTORY_BUDGET_TOKENS,
  DEFAULT_KEEP_RECENT_TOOL_TOKENS,
  sha256Text,
};
