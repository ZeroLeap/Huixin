"use strict";

const LEADING_THINK_RE = /^\s*<(thinking|think)\b[^>]*>/i;
const CLOSED_THINK_BLOCK_RE = /^\s*<(thinking|think)\b[^>]*>([\s\S]*?)<\/\1>\s*/i;
const ENGLISH_PROSE_RE = /(?:\b[A-Za-z]{2,}\b[\s,;:.'"-]+){4,}/;
const MULTI_WORD_ENGLISH_RE = /(?:\b[A-Za-z]{3,}\b\s+){3,}/;

/**
 * Splits leaked inline `<thinking>...</thinking>` (including unclosed `<thinking>...`
 * emitted by OpenAI-compatible Claude proxies before tool calls or CJK commentary)
 * into `{ hasInlineThinking, thought, text }`.
 * Only activates when `raw` begins with `<thinking>` or `<think>`, so code examples
 * or prose discussing XML tags inside normal replies are never altered.
 */
function splitInlineThinking(raw) {
  if (typeof raw !== "string" || !LEADING_THINK_RE.test(raw)) {
    return { hasInlineThinking: false, thought: "", text: typeof raw === "string" ? raw : "" };
  }
  let rest = raw;
  const thoughts = [];
  let matchedClosed = false;
  while (LEADING_THINK_RE.test(rest)) {
    const closed = CLOSED_THINK_BLOCK_RE.exec(rest);
    if (!closed) break;
    matchedClosed = true;
    if (closed[2] && closed[2].trim()) thoughts.push(closed[2].trim());
    rest = rest.slice(closed[0].length);
  }
  if (matchedClosed && !LEADING_THINK_RE.test(rest)) {
    return {
      hasInlineThinking: true,
      thought: thoughts.join("\n\n"),
      text: rest.replace(/^\s+/, ""),
    };
  }

  // Unclosed leading <thinking> block (e.g. proxy omitted </thinking> before CJK progress note or tool_calls)
  const body = rest.replace(LEADING_THINK_RE, "").replace(/^\r?\n/, "");
  let splitIdx = -1;
  if (ENGLISH_PROSE_RE.test(body)) {
    // Scan candidate boundaries after sentence punctuation or newline where trailing CJK text begins
    const boundaryRe = /[.!?\n][ \t]*([\u4e00-\u9fff])/g;
    let m;
    while ((m = boundaryRe.exec(body)) !== null) {
      const candidateIdx = m.index + m[0].length - 1;
      const before = body.slice(0, candidateIdx).trim();
      const after = body.slice(candidateIdx).trim();
      if (!after || !ENGLISH_PROSE_RE.test(before)) continue;
      // Ensure we are not inside a quoted prompt echo (e.g. "继续深度优化...") and trailing text is genuine CJK prose
      if (/["“”]$/.test(after) || MULTI_WORD_ENGLISH_RE.test(after)) continue;
      splitIdx = candidateIdx;
      break;
    }
  }
  if (splitIdx > 0) {
    const trailingThought = body.slice(0, splitIdx).trim();
    if (trailingThought) thoughts.push(trailingThought);
    return {
      hasInlineThinking: true,
      thought: thoughts.join("\n\n"),
      text: body.slice(splitIdx).trim(),
    };
  }
  if (body.trim()) thoughts.push(body.trim());
  return {
    hasInlineThinking: true,
    thought: thoughts.join("\n\n"),
    text: "",
  };
}

/**
 * Strips inline `<thinking>` blocks from assistant messages in Pi agent context
 * before converting to provider wire format, while preserving non-assistant messages
 * and unchanged assistant messages by reference.
 */
function sanitizeAssistantContextMessages(messages) {
  if (!Array.isArray(messages)) return messages;
  let changed = false;
  const next = messages.map(msg => {
    if (!msg || msg.role !== "assistant" || !Array.isArray(msg.content)) return msg;
    const hasLeak = msg.content.some(part => part?.type === "text" && typeof part.text === "string" && LEADING_THINK_RE.test(part.text));
    if (!hasLeak) return msg;
    changed = true;
    const hasNonText = msg.content.some(part => part?.type !== "text");
    const newContent = [];
    for (const part of msg.content) {
      if (part?.type === "text" && typeof part.text === "string" && LEADING_THINK_RE.test(part.text)) {
        const split = splitInlineThinking(part.text);
        if (split.text) newContent.push({ ...part, text: split.text });
      } else {
        newContent.push(part);
      }
    }
    if (!newContent.length && !hasNonText) {
      newContent.push({ type: "text", text: "" });
    }
    return { ...msg, content: newContent };
  });
  return changed ? next : messages;
}

/**
 * Cleans outgoing OpenAI-completions payload for Claude models so proxies (like CPA)
 * never replay `<thinking>` tags or unsigned `reasoning_content` back to Anthropic
 * (which otherwise triggers `claude refusal (reasoning_extraction)` on turn step >= 2).
 */
function sanitizeProviderPayload(payload, modelId, api) {
  if (!payload || typeof payload !== "object" || !Array.isArray(payload.messages)) return payload;
  const isClaudeOpenAIProxy = api === "openai-completions" && /claude/i.test(String(modelId || ""));
  for (const msg of payload.messages) {
    if (!msg || msg.role !== "assistant") continue;
    if (typeof msg.content === "string" && LEADING_THINK_RE.test(msg.content)) {
      const split = splitInlineThinking(msg.content);
      const hasToolCalls = Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0;
      msg.content = split.text ? split.text : (hasToolCalls ? null : "");
    } else if (Array.isArray(msg.content)) {
      const filtered = [];
      for (const part of msg.content) {
        if (part?.type === "text" && typeof part.text === "string" && LEADING_THINK_RE.test(part.text)) {
          const split = splitInlineThinking(part.text);
          if (split.text) filtered.push({ ...part, text: split.text });
        } else {
          filtered.push(part);
        }
      }
      const hasToolCalls = Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0;
      msg.content = filtered.length ? filtered : (hasToolCalls ? null : "");
    }
    if (isClaudeOpenAIProxy) {
      delete msg.reasoning_content;
      delete msg.reasoning;
      delete msg.reasoning_text;
      delete msg.reasoning_details;
    }
  }
  return payload;
}

module.exports = {
  LEADING_THINK_RE,
  splitInlineThinking,
  sanitizeAssistantContextMessages,
  sanitizeProviderPayload,
};
