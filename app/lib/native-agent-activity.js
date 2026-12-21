"use strict";

// Read-only activity trace reader for native subagents (Codex rollout logs,
// Antigravity subagent/swarm transcripts, Claude native observations).
// Never accepts filesystem paths from HTTP clients; strictly scoped to children
// actually observed inside the requested MH session (or its owned group lanes).
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const { redactString } = require("../../probes/lib/redact");

const SAFE_ID = /^[a-zA-Z0-9_-]{6,128}$/;
const SAFE_SWARM_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const MAX_READ_BYTES = 4 * 1024 * 1024;
const HEADER_READ_BYTES = 32 * 1024;
const MAX_TIMELINE_ITEMS = 100;
const MAX_TEXT = 2400;
const MAX_DETAIL = 1200;

function fail(statusCode, code) {
  return Object.assign(new Error(code), { statusCode, code });
}

function clip(value, max) {
  const s = String(value == null ? "" : value).trim();
  if (!s) return "";
  return s.length > max ? s.slice(0, max - 1) + "…" : s;
}

function cleanText(value, max) {
  if (typeof value !== "string") return "";
  const cleaned = redactString(value).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "");
  return clip(cleaned, max);
}

function firstLine(value, max = 96) {
  const line = String(value || "")
    .replace(/\r/g, "")
    .split("\n")
    .map((s) => s.replace(/^#+\s*/, "").replace(/\*\*/g, "").trim())
    .find(Boolean) || "";
  return clip(line, max);
}

function looksEncrypted(value) {
  return typeof value === "string" && /^gAAAAA[A-Za-z0-9_-]{24,}/.test(value.trim());
}

function inside(root, file) {
  const rel = path.relative(root, file);
  return !rel.startsWith(".." + path.sep) && rel !== ".." && !path.isAbsolute(rel);
}

async function readBoundedFile(filePath) {
  const handle = await fs.open(filePath, "r");
  try {
    const stat = await handle.stat();
    const size = stat.size;
    let headerText = "";
    let bodyText = "";
    let truncatedFile = false;
    if (size <= MAX_READ_BYTES) {
      const buf = Buffer.alloc(size);
      if (size > 0) await handle.read(buf, 0, size, 0);
      bodyText = buf.toString("utf8");
      headerText = bodyText.slice(0, HEADER_READ_BYTES);
    } else {
      truncatedFile = true;
      const hLen = Math.min(HEADER_READ_BYTES, size);
      const hBuf = Buffer.alloc(hLen);
      await handle.read(hBuf, 0, hLen, 0);
      headerText = hBuf.toString("utf8");
      const bBuf = Buffer.alloc(MAX_READ_BYTES);
      await handle.read(bBuf, 0, MAX_READ_BYTES, size - MAX_READ_BYTES);
      let slice = bBuf;
      const firstNl = slice.indexOf(10);
      if (firstNl >= 0) slice = slice.subarray(firstNl + 1);
      bodyText = slice.toString("utf8");
    }
    return { stat, headerText, bodyText, truncatedFile };
  } finally {
    await handle.close();
  }
}

function parseJsonl(text) {
  const rows = [];
  for (const raw of String(text || "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) rows.push(parsed);
    } catch (_) {
      // Ignore partial trailing lines from active writers.
    }
  }
  return rows;
}

function collectSessionGroup(relay, sessionId) {
  const session = relay && typeof relay.getSession === "function" ? relay.getSession(sessionId) : null;
  if (!session) throw fail(404, "session_not_found");
  const allSessions = [session];
  const seen = new Set([session.id]);
  const lanes = session.groupLanes && typeof session.groupLanes === "object" ? Object.values(session.groupLanes) : [];
  for (const laneId of lanes) {
    if (typeof laneId !== "string" || !laneId || seen.has(laneId)) continue;
    const lane = relay.getSession(laneId);
    if (lane && lane.parentSessionId === session.id && !lane.panelSideChatOf) {
      seen.add(lane.id);
      allSessions.push(lane);
    }
  }
  return { session, allSessions };
}

function collectAntigravityParents(relay, sessionId) {
  const { session, allSessions } = collectSessionGroup(relay, sessionId);
  const byParent = new Map();
  const addParent = (parentNativeId, owner, meta = {}) => {
    if (typeof parentNativeId !== "string" || !SAFE_ID.test(parentNativeId)) return;
    const prev = byParent.get(parentNativeId);
    if (!prev) {
      byParent.set(parentNativeId, {
        parentNativeId,
        ownerSessionId: owner.id,
        hasLiveMessage: Boolean(meta.live),
        hasSwarmSignal: Boolean(meta.swarmSignal),
        messageIds: meta.messageId ? [meta.messageId] : [],
      });
    } else {
      if (meta.live) prev.hasLiveMessage = true;
      if (meta.swarmSignal) prev.hasSwarmSignal = true;
      if (meta.messageId && !prev.messageIds.includes(meta.messageId)) prev.messageIds.push(meta.messageId);
    }
  };
  for (const owner of allSessions) {
    const msgs = owner.messages || [];
    for (const msg of msgs) {
      if (!msg || msg.role !== "agent") continue;
      if (msg.engine !== "antigravity" && msg.nativeRun?.engine !== "antigravity") continue;
      const pid = msg.nativeRun?.nativeId || msg.nativeId || owner.nativeIds?.antigravity || (owner.engine === "antigravity" ? owner.nativeId : null);
      const live = msg.status === "streaming" || msg.status === "stopping";
      const items = msg.execution?.items || [];
      const swarmSignal = items.some((it) => {
        if (!it) return false;
        if (it.collaboration?.source === "antigravity-native" && it.collaboration?.tool === "swarm") return true;
        return /^(?:Run\s+)?(?:swarm|read_board|post_message|swarm_wait)$/i.test(String(it.title || "").trim());
      });
      addParent(pid, owner, { live, swarmSignal, messageId: msg.id });
    }
    const fallbackPid = owner.nativeIds?.antigravity || (owner.engine === "antigravity" ? owner.nativeId : null);
    if (fallbackPid) addParent(fallbackPid, owner, {});
  }
  return { session, allSessions, parents: [...byParent.values()] };
}

function findObservedChild(relay, sessionId, childId) {
  const { allSessions } = collectSessionGroup(relay, sessionId);
  let matched = null;
  for (const owner of allSessions) {
    for (const msg of owner.messages || []) {
      if (!msg || msg.role !== "agent") continue;
      for (const item of msg.execution?.items || []) {
        const c = item && item.collaboration;
        if (!c || typeof c !== "object") continue;
        const source = c.source;
        if (source === "codex-native" || source === "antigravity-native") {
          const receivers = Array.isArray(c.receiverThreadIds) ? c.receiverThreadIds : [];
          const states = c.agentsStates && typeof c.agentsStates === "object" ? c.agentsStates : {};
          const hasChild = receivers.includes(childId) || Object.prototype.hasOwnProperty.call(states, childId);
          if (!hasChild) continue;
          const st = states[childId] && typeof states[childId] === "object" ? states[childId] : null;
          if (!matched) {
            matched = {
              source,
              engine: msg.engine || (source === "codex-native" ? "codex" : "antigravity"),
              parentNativeId: c.threadId || c.senderThreadId || owner.nativeIds?.[msg.engine] || owner.nativeId || null,
              model: c.model || null,
              prompt: c.prompt || null,
              lastStatus: st?.status || null,
              lastMessage: st?.message || null,
              title: st?.title || c.agentPath || null,
            };
          } else {
            if (!matched.parentNativeId && (c.threadId || c.senderThreadId)) matched.parentNativeId = c.threadId || c.senderThreadId;
            if (!matched.model && c.model) matched.model = c.model;
            if (!matched.prompt && c.prompt) matched.prompt = c.prompt;
            if (st?.status) matched.lastStatus = st.status;
            if (st?.message) matched.lastMessage = st.message;
            if (st?.title) matched.title = st.title;
          }
        } else if (source === "claude-native") {
          const id = c.toolCallId || item.id;
          if (id !== childId) continue;
          matched = {
            source,
            engine: "claude",
            parentNativeId: c.sessionId || owner.nativeIds?.claude || owner.nativeId || null,
            model: c.model || null,
            prompt: c.prompt || null,
            description: c.description || null,
            subagentType: c.subagentType || null,
            lastStatus: c.status || item.status || null,
            lastMessage: c.message || null,
            title: c.description || c.subagentType || childId,
          };
        }
      }
    }
  }
  if (!matched) throw fail(404, "native_agent_not_found");
  return matched;
}

function summarizeCodexExecInput(rawInput) {
  const text = String(rawInput || "").trim();
  if (!text) return "";
  const cmds = [];
  const re = /\bcmd\s*:\s*(["'`])((?:\\.|(?!\1)[\s\S])*?)\1/g;
  let m;
  while ((m = re.exec(text)) && cmds.length < 3) {
    const cleaned = m[2].replace(/\\n/g, " ").replace(/\\"/g, '"').replace(/\s+/g, " ").trim();
    if (cleaned) cmds.push(clip(redactString(cleaned), 120));
  }
  if (cmds.length) return cmds.join(" ; ");
  return firstLine(redactString(text), 120);
}

function formatCodexOutput(rawOut) {
  if (typeof rawOut === "string") return cleanText(rawOut, MAX_DETAIL);
  if (Array.isArray(rawOut)) {
    const joined = rawOut
      .map((part) => (typeof part === "string" ? part : part && typeof part.text === "string" ? part.text : ""))
      .filter(Boolean)
      .join("\n");
    return cleanText(joined, MAX_DETAIL);
  }
  if (rawOut && typeof rawOut === "object") {
    return cleanText(JSON.stringify(rawOut), MAX_DETAIL);
  }
  return "";
}

function extractCodexTextContent(content) {
  if (typeof content === "string") return cleanText(content, MAX_TEXT);
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    if (part.type === "encrypted_content") continue;
    if (typeof part.text === "string" && !looksEncrypted(part.text)) parts.push(part.text);
  }
  return cleanText(parts.join("\n"), MAX_TEXT);
}

function summarizeCodexFunctionCall(name, rawArgs) {
  let args = null;
  if (typeof rawArgs === "string") {
    try { args = JSON.parse(rawArgs); } catch (_) { args = null; }
  } else if (rawArgs && typeof rawArgs === "object") {
    args = rawArgs;
  }
  if (name === "send_message" && args) {
    const target = typeof args.target === "string" ? args.target : "";
    const msg = typeof args.message === "string" && !looksEncrypted(args.message) ? cleanText(args.message, 600) : "";
    return {
      title: target ? `向 ${target} 发送协作消息` : "发送协作消息",
      detail: msg || (typeof args.message === "string" && looksEncrypted(args.message) ? "（协作消息正文已由引擎加密）" : ""),
    };
  }
  if (name === "spawn_agent" && args) {
    const taskName = typeof args.task_name === "string" ? args.task_name : "";
    const msg = typeof args.message === "string" && !looksEncrypted(args.message) ? cleanText(args.message, 600) : "";
    return {
      title: taskName ? `派生子任务 · ${taskName}` : "派生子任务",
      detail: msg,
    };
  }
  if (args) {
    const safePairs = [];
    for (const [k, v] of Object.entries(args)) {
      if (typeof v === "string" && looksEncrypted(v)) continue;
      if (typeof v === "string" && v.trim()) safePairs.push(`${k}: ${clip(redactString(v.trim()), 140)}`);
      else if (typeof v === "number" || typeof v === "boolean") safePairs.push(`${k}: ${v}`);
      if (safePairs.length >= 4) break;
    }
    return { title: name || "tool", detail: safePairs.join("\n") };
  }
  return { title: name || "tool", detail: "" };
}

function summarizeAgyToolCall(call) {
  const name = String(call?.name || "tool");
  const args = call?.args && typeof call.args === "object" ? call.args : {};
  const stripQuotes = (v) => String(v == null ? "" : v).replace(/^"+|"+$/g, "").replace(/\\\\/g, "\\");
  if ((name === "read_file" || name === "edit_file" || name === "write_file") && args.Path) {
    const p = stripQuotes(args.Path);
    const label = name === "read_file" ? "读取" : name === "edit_file" ? "编辑" : "写入";
    return { title: `${label} ${path.basename(p) || p}`, detail: cleanText(p, 400) };
  }
  if (name === "run_command") {
    const summary = args.toolSummary ? stripQuotes(args.toolSummary) : "";
    const cmd = args.CommandLine ? stripQuotes(args.CommandLine) : "";
    return { title: summary ? `命令 · ${clip(summary, 80)}` : `命令 · ${firstLine(cmd, 80)}`, detail: cleanText(cmd, 800) };
  }
  if (name === "post_message") {
    const msg = args.text ? stripQuotes(args.text) : "";
    return { title: "发送到蜂群留言板", detail: cleanText(msg, 800) };
  }
  if (name === "read_board") return { title: "读取蜂群留言板", detail: "" };
  if (name === "swarm_wait") return { title: "等待蜂群消息", detail: "" };
  const preview = Object.entries(args)
    .slice(0, 3)
    .map(([k, v]) => `${k}: ${clip(redactString(stripQuotes(v)), 120)}`)
    .join("\n");
  return { title: name, detail: preview };
}

function parseCodexRollout(headerText, bodyText, childId, parentNativeId) {
  const headerRows = parseJsonl(headerText);
  const metaRow = headerRows.find((r) => r.type === "session_meta" && r.payload && typeof r.payload === "object");
  const meta = metaRow ? metaRow.payload : null;
  if (!meta || meta.id !== childId) return { available: false, reason: "meta_mismatch" };
  if (parentNativeId) {
    const recordedParent = meta.parent_thread_id || meta.forked_from_id || meta.session_id || meta.source?.subagent?.thread_spawn?.parent_thread_id || null;
    if (recordedParent && recordedParent !== parentNativeId) return { available: false, reason: "parent_mismatch" };
  }

  const rows = parseJsonl(bodyText);
  // Codex forked subagents inherit the parent's rollout prefix up to NEW_TASK.
  const newTaskIdx = rows.findIndex((r) =>
    r.type === "response_item" &&
    r.payload?.type === "agent_message" &&
    Array.isArray(r.payload.content) &&
    r.payload.content.some((c) => typeof c?.text === "string" && c.text.includes("Message Type: NEW_TASK"))
  );
  const ownRows = newTaskIdx >= 0 ? rows.slice(newTaskIdx) : rows;

  const timeline = [];
  const toolByCallId = new Map();
  const counts = { thoughts: 0, tools: 0, messages: 0 };
  let model = meta.model || null;
  let prompt = null;
  let usage = null;

  for (let i = 0; i < ownRows.length; i++) {
    const row = ownRows[i];
    const ts = typeof row.timestamp === "string" ? row.timestamp : null;
    if (row.type === "turn_context" && row.payload?.model) {
      model = String(row.payload.model);
      continue;
    }
    if (row.type === "event_msg" && row.payload?.type === "token_count" && row.payload.info) {
      const info = row.payload.info;
      const lastTot = Number.isSafeInteger(info.last_token_usage?.total_tokens) ? info.last_token_usage.total_tokens : null;
      const cap = Number.isSafeInteger(info.model_context_window) && info.model_context_window > 0 ? info.model_context_window : null;
      const totalTot = Number.isSafeInteger(info.total_token_usage?.total_tokens) ? info.total_token_usage.total_tokens : null;
      const cached = Number.isSafeInteger(info.total_token_usage?.cached_input_tokens) ? info.total_token_usage.cached_input_tokens : null;
      if (lastTot !== null || cap !== null || totalTot !== null) {
        usage = { lastTotalTokens: lastTot, capacityTokens: cap, totalTokens: totalTot, cachedInputTokens: cached };
      }
      continue;
    }
    if (row.type !== "response_item" || !row.payload || typeof row.payload !== "object") continue;
    const p = row.payload;

    if (p.type === "message" && p.role === "user" && !prompt) {
      const text = extractCodexTextContent(p.content);
      if (text && !/^(?:#\s*AGENTS\.md|<INSTRUCTIONS>|<environment_context>|<permissions)/i.test(text)) {
        prompt = clip(text, 1600);
      }
      continue;
    }

    if (p.type === "reasoning") {
      const summaries = Array.isArray(p.summary)
        ? p.summary.map((s) => (typeof s === "string" ? s : s && typeof s.text === "string" ? s.text : "")).filter(Boolean)
        : [];
      const text = cleanText(summaries.join("\n\n"), MAX_TEXT);
      if (!text) continue;
      counts.thoughts++;
      timeline.push({
        id: String(p.id || `thought-${i}`),
        kind: "thought",
        title: firstLine(text, 92) || "思考步骤",
        text,
        status: "completed",
        timestamp: ts,
      });
      continue;
    }

    if (p.type === "custom_tool_call") {
      counts.tools++;
      const name = String(p.name || "tool");
      const preview = name === "exec" ? summarizeCodexExecInput(p.input) : firstLine(redactString(String(p.input || "")), 100);
      const entry = {
        id: String(p.call_id || p.id || `ctc-${i}`),
        kind: "tool",
        toolName: name,
        title: preview ? `${name} · ${preview}` : name,
        text: cleanText(typeof p.input === "string" ? p.input : JSON.stringify(p.input || ""), MAX_DETAIL),
        output: "",
        status: p.status === "failed" ? "failed" : "completed",
        timestamp: ts,
      };
      if (p.call_id) toolByCallId.set(p.call_id, entry);
      timeline.push(entry);
      continue;
    }

    if (p.type === "custom_tool_call_output" && p.call_id && toolByCallId.has(p.call_id)) {
      const entry = toolByCallId.get(p.call_id);
      const out = formatCodexOutput(p.output);
      if (out) entry.output = out;
      continue;
    }

    if (p.type === "function_call") {
      counts.tools++;
      const name = String(p.name || "tool");
      const info = summarizeCodexFunctionCall(name, p.arguments);
      const entry = {
        id: String(p.call_id || p.id || `fc-${i}`),
        kind: "tool",
        toolName: name,
        title: info.title,
        text: info.detail,
        output: "",
        status: p.status === "failed" ? "failed" : "completed",
        timestamp: ts,
      };
      if (p.call_id) toolByCallId.set(p.call_id, entry);
      timeline.push(entry);
      continue;
    }

    if (p.type === "function_call_output" && p.call_id && toolByCallId.has(p.call_id)) {
      const entry = toolByCallId.get(p.call_id);
      const out = formatCodexOutput(p.output);
      if (out) entry.output = out;
      continue;
    }

    if (p.type === "message" && p.role === "assistant") {
      const text = extractCodexTextContent(p.content);
      if (!text) continue;
      counts.messages++;
      const isFinal = p.phase === "final_answer";
      timeline.push({
        id: String(p.id || `msg-${i}`),
        kind: "message",
        title: isFinal ? "阶段结论 / 汇报" : "工作说明",
        text,
        isFinal,
        status: p.status === "failed" ? "failed" : "completed",
        timestamp: ts,
      });
    }
  }

  const truncated = timeline.length > MAX_TIMELINE_ITEMS;
  const sliced = truncated ? timeline.slice(-MAX_TIMELINE_ITEMS) : timeline;
  return {
    available: true,
    model,
    prompt,
    usage,
    counts,
    timeline: sliced,
    truncated,
  };
}

function parseAntigravityTranscript(bodyText, boardPosts) {
  const rows = parseJsonl(bodyText);
  const timeline = [];
  const counts = { thoughts: 0, tools: 0, messages: 0 };
  let model = null;
  let usage = null;
  let pendingTools = [];

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const ts = typeof row.created_at === "string" ? row.created_at : null;
    if (row.type === "PLANNER_RESPONSE") {
      if (typeof row.model === "string" && row.model) model = row.model;
      const inTok = Number.isSafeInteger(row.input_tokens) ? row.input_tokens : null;
      const cacheTok = Number.isSafeInteger(row.cache_read_tokens) ? row.cache_read_tokens : null;
      const outTok = Number.isSafeInteger(row.output_tokens) ? row.output_tokens : null;
      if (inTok !== null || cacheTok !== null || outTok !== null) {
        const lastTotal = (inTok || 0) + (cacheTok || 0) + (outTok || 0);
        usage = {
          lastTotalTokens: lastTotal > 0 ? lastTotal : null,
          capacityTokens: null,
          totalTokens: null,
          cachedInputTokens: cacheTok,
        };
      }
      if (typeof row.thinking === "string" && row.thinking.trim()) {
        const text = cleanText(row.thinking, MAX_TEXT);
        if (text) {
          counts.thoughts++;
          timeline.push({
            id: `agy-think-${row.step_index ?? i}`,
            kind: "thought",
            title: firstLine(text, 92) || "思考步骤",
            text,
            status: "completed",
            timestamp: ts,
          });
        }
      }
      pendingTools = [];
      if (Array.isArray(row.tool_calls)) {
        for (let j = 0; j < row.tool_calls.length; j++) {
          const call = row.tool_calls[j];
          if (!call || typeof call !== "object") continue;
          counts.tools++;
          const info = summarizeAgyToolCall(call);
          const entry = {
            id: `agy-tool-${row.step_index ?? i}-${j}`,
            kind: "tool",
            toolName: String(call.name || "tool"),
            title: info.title,
            text: info.detail,
            output: "",
            status: row.status === "ERROR" ? "failed" : "completed",
            timestamp: ts,
          };
          pendingTools.push(entry);
          timeline.push(entry);
        }
      }
      if (typeof row.content === "string" && row.content.trim()) {
        const text = cleanText(row.content, MAX_TEXT);
        if (text) {
          counts.messages++;
          timeline.push({
            id: `agy-msg-${row.step_index ?? i}`,
            kind: "message",
            title: "工作汇报",
            text,
            isFinal: false,
            status: "completed",
            timestamp: ts,
          });
        }
      }
      continue;
    }
    if (row.type === "GENERIC" && pendingTools.length && typeof row.content === "string" && row.content.trim()) {
      const target = pendingTools.shift();
      const body = row.content.replace(/^(?:Created At:.*\n|Completed At:.*\n)+/gm, "").trim();
      if (target && body) target.output = cleanText(body, MAX_DETAIL);
    }
  }

  for (const post of boardPosts || []) {
    const text = cleanText(post.text, MAX_TEXT);
    if (!text) continue;
    counts.messages++;
    timeline.push({
      id: `swarm-board-${post.seq}`,
      kind: "board",
      title: `蜂群留言板 #${post.seq}`,
      text,
      isFinal: /\[done\]/i.test(text),
      status: "completed",
      timestamp: typeof post.time === "string" ? post.time : null,
    });
  }

  // Highlight last assistant/board reply if none explicitly tagged final.
  if (!timeline.some((t) => t.isFinal)) {
    for (let i = timeline.length - 1; i >= 0; i--) {
      if (timeline[i].kind === "message" || timeline[i].kind === "board") {
        timeline[i].isFinal = true;
        break;
      }
    }
  }

  const truncated = timeline.length > MAX_TIMELINE_ITEMS;
  const sliced = truncated ? timeline.slice(-MAX_TIMELINE_ITEMS) : timeline;
  return {
    available: true,
    model,
    usage,
    counts,
    timeline: sliced,
    truncated,
  };
}

function createNativeAgentActivity(options = {}) {
  const env = options.env || process.env;
  const home = options.home || os.homedir();
  const codexRoots = Array.isArray(options.codexRoots)
    ? options.codexRoots
    : [path.join(env.CODEX_HOME || path.join(home, ".codex"), "sessions")];
  const antigravityRoots = Array.isArray(options.antigravityRoots)
    ? options.antigravityRoots
    : [path.join(home, ".gemini", "antigravity-cli"), path.join(home, ".gemini", "antigravity")];

  const codexFileCache = new Map();

  async function locateCodexFile(childId) {
    if (!SAFE_ID.test(childId)) return null;
    const cached = codexFileCache.get(childId);
    if (cached) {
      try {
        await fs.access(cached);
        return cached;
      } catch (_) {
        codexFileCache.delete(childId);
      }
    }
    const suffix = `-${childId}.jsonl`;
    const exact = `${childId}.jsonl`;

    async function walk(dir, depth) {
      if (depth > 4) return null;
      let entries;
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch (_) {
        return null;
      }
      // Check files first, then subdirectories sorted descending (newest dates first).
      const dirs = [];
      for (const entry of entries) {
        if (entry.isFile()) {
          if (entry.name.endsWith(suffix) || entry.name === exact) {
            return path.join(dir, entry.name);
          }
        } else if (entry.isDirectory()) {
          dirs.push(entry.name);
        }
      }
      dirs.sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
      for (const name of dirs) {
        const hit = await walk(path.join(dir, name), depth + 1);
        if (hit) return hit;
      }
      return null;
    }

    for (const root of codexRoots) {
      const hit = await walk(root, 0);
      if (hit && inside(root, hit)) {
        if (codexFileCache.size > 200) codexFileCache.clear();
        codexFileCache.set(childId, hit);
        return hit;
      }
    }
    return null;
  }

  async function readCodexActivity(observed, childId) {
    const filePath = await locateCodexFile(childId);
    if (!filePath) return { available: false, reason: "log_not_found", timeline: [] };
    try {
      const { stat, headerText, bodyText, truncatedFile } = await readBoundedFile(filePath);
      const parsed = parseCodexRollout(headerText, bodyText, childId, observed.parentNativeId);
      if (!parsed.available) return { available: false, reason: parsed.reason, timeline: [] };
      return {
        childId,
        source: "codex-native",
        available: true,
        model: parsed.model || observed.model || null,
        prompt: observed.prompt || parsed.prompt || null,
        usage: parsed.usage || null,
        counts: parsed.counts,
        timeline: parsed.timeline,
        truncated: parsed.truncated || truncatedFile,
        updatedAt: stat.mtime ? stat.mtime.toISOString() : new Date().toISOString(),
      };
    } catch (_) {
      return { available: false, reason: "read_error", timeline: [] };
    }
  }

  async function readAntigravityActivity(observed, childId) {
    let conversationId = null;
    let boardPosts = [];
    let swarmPrompt = null;

    if (childId.startsWith("swarm:")) {
      const memberName = childId.slice(6);
      if (!SAFE_SWARM_NAME.test(memberName) || !observed.parentNativeId || !SAFE_ID.test(observed.parentNativeId)) {
        return { available: false, reason: "invalid_swarm_identity", timeline: [] };
      }
      for (const root of antigravityRoots) {
        const swarmDir = path.join(root, "brain", observed.parentNativeId, ".system_generated", "swarm");
        if (!inside(root, swarmDir)) continue;
        try {
          const membersRaw = await fs.readFile(path.join(swarmDir, "members.json"), "utf8");
          const membersJson = JSON.parse(membersRaw);
          const entry = membersJson?.members && membersJson.members[memberName];
          if (entry && typeof entry.conversation_id === "string" && SAFE_ID.test(entry.conversation_id)) {
            conversationId = entry.conversation_id;
          }
          try {
            const boardRaw = await fs.readFile(path.join(swarmDir, "board.jsonl"), "utf8");
            const posts = parseJsonl(boardRaw);
            boardPosts = posts.filter((p) => p && p.agent === memberName);
            const mentionRe = new RegExp(`@${memberName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i");
            const brief = posts.find((p) => p && p.agent === "coordinator" && typeof p.text === "string" && mentionRe.test(p.text));
            if (brief) swarmPrompt = cleanText(brief.text, 1600);
          } catch (_) {
            // board.jsonl optional
          }
          if (conversationId) break;
        } catch (_) {
          // try next root
        }
      }
    } else if (SAFE_ID.test(childId)) {
      conversationId = childId;
    }

    let filePath = null;
    if (conversationId) {
      for (const root of antigravityRoots) {
        const candidate = path.join(root, "brain", conversationId, ".system_generated", "logs", "transcript.jsonl");
        if (!inside(root, candidate)) continue;
        try {
          await fs.access(candidate);
          filePath = candidate;
          break;
        } catch (_) {
          // try next root
        }
      }
    }

    if (!filePath && !boardPosts.length) {
      return { available: false, reason: "log_not_found", timeline: [] };
    }

    try {
      let stat = null;
      let bodyText = "";
      let truncatedFile = false;
      if (filePath) {
        const read = await readBoundedFile(filePath);
        stat = read.stat;
        bodyText = read.bodyText;
        truncatedFile = read.truncatedFile;
      }
      const parsed = parseAntigravityTranscript(bodyText, boardPosts);
      return {
        childId,
        conversationId,
        source: "antigravity-native",
        available: true,
        model: parsed.model || observed.model || null,
        prompt: observed.prompt || swarmPrompt || null,
        usage: parsed.usage || null,
        counts: parsed.counts,
        timeline: parsed.timeline,
        truncated: parsed.truncated || truncatedFile,
        updatedAt: stat?.mtime ? stat.mtime.toISOString() : new Date().toISOString(),
      };
    } catch (_) {
      return { available: false, reason: "read_error", timeline: [] };
    }
  }

  async function peekWorkerLiveStep(conversationId) {
    if (!conversationId || !SAFE_ID.test(conversationId)) return null;
    for (const root of antigravityRoots) {
      const candidate = path.join(root, "brain", conversationId, ".system_generated", "logs", "transcript.jsonl");
      if (!inside(root, candidate)) continue;
      try {
        const handle = await fs.open(candidate, "r");
        try {
          const stat = await handle.stat();
          const size = stat.size;
          if (!size) return { mtimeMs: stat.mtimeMs, step: "" };
          const tailLen = Math.min(24 * 1024, size);
          const buf = Buffer.alloc(tailLen);
          await handle.read(buf, 0, tailLen, size - tailLen);
          let text = buf.toString("utf8");
          if (size > tailLen) {
            const nl = text.indexOf("\n");
            if (nl >= 0) text = text.slice(nl + 1);
          }
          const rows = parseJsonl(text);
          let step = "";
          for (let i = rows.length - 1; i >= 0; i--) {
            const row = rows[i];
            if (!row || row.type !== "PLANNER_RESPONSE") continue;
            if (Array.isArray(row.tool_calls) && row.tool_calls.length) {
              step = summarizeAgyToolCall(row.tool_calls[row.tool_calls.length - 1]).title;
              break;
            }
            if (typeof row.thinking === "string" && row.thinking.trim()) {
              step = "思考：" + firstLine(cleanText(row.thinking, 160), 72);
              break;
            }
          }
          return { mtimeMs: stat.mtimeMs, step: clip(step, 96) };
        } finally {
          await handle.close();
        }
      } catch (_) {
        // try next root
      }
    }
    return null;
  }

  async function locateSwarmDir(parentNativeId) {
    if (!parentNativeId || !SAFE_ID.test(parentNativeId)) return null;
    for (const root of antigravityRoots) {
      const swarmDir = path.join(root, "brain", parentNativeId, ".system_generated", "swarm");
      if (!inside(root, swarmDir)) continue;
      try {
        const stat = await fs.stat(swarmDir);
        if (stat.isDirectory()) return { root, swarmDir };
      } catch (_) {
        // try next root
      }
    }
    return null;
  }

  async function readJsonOptional(filePath) {
    try {
      const stat = await fs.stat(filePath);
      if (stat.size > MAX_READ_BYTES) return { data: null, mtimeMs: stat.mtimeMs };
      const raw = await fs.readFile(filePath, "utf8");
      const parsed = JSON.parse(raw);
      return { data: parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null, mtimeMs: stat.mtimeMs };
    } catch (_) {
      return { data: null, mtimeMs: 0 };
    }
  }

  async function readSwarmForSession(relay, sessionId) {
    const { session, parents } = collectAntigravityParents(relay, sessionId);
    if (!parents.length) return { available: false, reason: "no_antigravity_session" };

    let chosen = null;
    for (const parent of parents) {
      const found = await locateSwarmDir(parent.parentNativeId);
      if (!found) continue;
      const [swarmMeta, membersMeta, planMeta] = await Promise.all([
        readJsonOptional(path.join(found.swarmDir, "swarm.json")),
        readJsonOptional(path.join(found.swarmDir, "members.json")),
        readJsonOptional(path.join(found.swarmDir, "plan.json")),
      ]);
      let boardRows = [];
      let boardMtimeMs = 0;
      let boardTruncated = false;
      try {
        const read = await readBoundedFile(path.join(found.swarmDir, "board.jsonl"));
        boardMtimeMs = read.stat?.mtimeMs || 0;
        boardTruncated = read.truncatedFile;
        boardRows = parseJsonl(read.bodyText);
      } catch (_) {
        // board.jsonl optional
      }
      const mtimeMs = Math.max(swarmMeta.mtimeMs, membersMeta.mtimeMs, planMeta.mtimeMs, boardMtimeMs);
      if (!membersMeta.data && !planMeta.data && !boardRows.length && !swarmMeta.data) continue;
      if (!chosen || (parent.hasSwarmSignal && !chosen.parent.hasSwarmSignal) || mtimeMs > chosen.mtimeMs) {
        chosen = { parent, found, swarmMeta, membersMeta, planMeta, boardRows, boardTruncated, mtimeMs };
      }
    }
    if (!chosen) return { available: false, reason: "swarm_not_found" };

    const { parent, swarmMeta, membersMeta, planMeta, boardRows, boardTruncated } = chosen;
    let latestMtimeMs = chosen.mtimeMs;

    const MAX_BOARD_POSTS = 120;
    const mentionRe = /(?:^|[\s(（【\[])@([a-zA-Z0-9][a-zA-Z0-9_-]{0,31})/g;
    const allPosts = [];
    for (let i = 0; i < boardRows.length; i++) {
      const row = boardRows[i];
      if (!row || typeof row !== "object") continue;
      const agent = typeof row.agent === "string" && row.agent.trim() ? cleanText(row.agent.trim(), 64) : "unknown";
      const text = cleanText(typeof row.text === "string" ? row.text : "", MAX_TEXT);
      if (!text) continue;
      const mentions = [];
      let m;
      mentionRe.lastIndex = 0;
      while ((m = mentionRe.exec(text)) && mentions.length < 16) {
        const target = m[1];
        if (!mentions.includes(target)) mentions.push(target);
      }
      const seq = Number.isSafeInteger(row.seq) ? row.seq : i + 1;
      const isDone = /^(?:@[a-zA-Z0-9#_-]+\s+)*\[done\](?:\s|$)/i.test(text);
      const isStall = /^(?:@[a-zA-Z0-9#_-]+\s+)*\[stall\](?:\s|$)/i.test(text);
      allPosts.push({
        seq,
        agent,
        text,
        summary: firstLine(text.replace(/^(?:@[a-zA-Z0-9#_-]+\s+)+/g, "").replace(/^\[(?:done|stall)\]\s*/i, ""), 120),
        time: typeof row.time === "string" ? row.time : null,
        mentions,
        isDone,
        isStall,
        isBroadcast: mentions.includes("all"),
      });
    }

    const headSeq = allPosts.length ? allPosts[allPosts.length - 1].seq : 0;
    let lastCoordinatorDoneSeq = 0;
    let lastCoordinatorAssignSeq = 0;
    const postsByAgent = new Map();
    for (const post of allPosts) {
      if (!postsByAgent.has(post.agent)) postsByAgent.set(post.agent, []);
      postsByAgent.get(post.agent).push(post);
      if (post.agent === "coordinator") {
        if (post.isDone && !post.mentions.length) lastCoordinatorDoneSeq = Math.max(lastCoordinatorDoneSeq, post.seq);
        else if (post.mentions.length) lastCoordinatorAssignSeq = Math.max(lastCoordinatorAssignSeq, post.seq);
      }
    }
    const swarmDone = lastCoordinatorDoneSeq > 0 && lastCoordinatorDoneSeq >= lastCoordinatorAssignSeq;

    const rawPlan = planMeta.data || null;
    const planTasks = rawPlan && rawPlan.tasks && typeof rawPlan.tasks === "object" && !Array.isArray(rawPlan.tasks)
      ? Object.fromEntries(Object.entries(rawPlan.tasks).slice(0, 128)
        .filter(([k, v]) => SAFE_SWARM_NAME.test(k) && typeof v === "string")
        .map(([k, v]) => [k, cleanText(v, 240)]))
      : {};
    const planGoal = rawPlan && rawPlan.goal && typeof rawPlan.goal === "object"
      ? {
        title: cleanText(rawPlan.goal.title || "", 160),
        line: cleanText(rawPlan.goal.line || "", 240),
      }
      : null;
    const planThreads = rawPlan && Array.isArray(rawPlan.threads)
      ? rawPlan.threads.slice(0, 12).map((th, idx) => ({
        id: cleanText(th?.id || `thread-${idx + 1}`, 64),
        title: cleanText(th?.title || "", 160),
        goal: cleanText(th?.goal || "", 240),
        tasks: Array.isArray(th?.tasks) ? th.tasks.filter((name) => typeof name === "string" && SAFE_SWARM_NAME.test(name)).slice(0, 32) : [],
      }))
      : [];

    const rawMembers = membersMeta.data?.members && typeof membersMeta.data.members === "object" && !Array.isArray(membersMeta.data.members)
      ? membersMeta.data.members
      : {};
    const members = [];
    let coordinatorInfo = null;
    const workerNames = Object.keys(rawMembers).slice(0, 128);
    // Peek live transcripts only for workers (up to 8) so running workers show live steps.
    const livePeeks = new Map();
    const peekTargets = workerNames
      .filter((name) => name !== "coordinator" && SAFE_SWARM_NAME.test(name) && rawMembers[name] && !rawMembers[name].killed)
      .slice(0, 8);
    await Promise.all(peekTargets.map(async (name) => {
      const convId = rawMembers[name]?.conversation_id;
      const peek = await peekWorkerLiveStep(convId);
      if (peek) {
        livePeeks.set(name, peek);
        if (peek.mtimeMs > latestMtimeMs) latestMtimeMs = peek.mtimeMs;
      }
    }));

    for (const name of workerNames) {
      const entry = rawMembers[name];
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      if (name === "coordinator" || entry.role === "coordinator") {
        coordinatorInfo = {
          name: "coordinator",
          conversationId: typeof entry.conversation_id === "string" && SAFE_ID.test(entry.conversation_id) ? entry.conversation_id : parent.parentNativeId,
          model: cleanText(entry.applied_model || entry.model || entry.desired_model || "", 120) || null,
          wakeMode: cleanText(entry.wake_mode || "", 32) || null,
          lastReadSeq: Number.isSafeInteger(entry.last_read_seq) ? entry.last_read_seq : 0,
        };
        continue;
      }
      if (!SAFE_SWARM_NAME.test(name)) continue;
      const agentPosts = postsByAgent.get(name) || [];
      const lastPost = agentPosts.length ? agentPosts[agentPosts.length - 1] : null;
      const postedDone = agentPosts.some((p) => p.isDone);
      const wakeMode = typeof entry.wake_mode === "string" ? entry.wake_mode.trim().toLowerCase() : "";
      const phase = String(entry.phase || entry.desired_state || "").trim().toUpperCase();
      let state = "unknown";
      if (entry.killed === true) state = "killed";
      else if (phase === "STOPPED" || phase === "CANCELLED" || phase === "CANCELED") state = "interrupted";
      else if (!swarmDone && wakeMode === "working") state = "running";
      else if (postedDone) state = "done";
      else if (wakeMode === "mentions" || wakeMode === "anything") state = swarmDone ? "idle" : "waiting";
      else if (phase === "RUNNING") state = swarmDone ? "idle" : "running";

      const childId = "swarm:" + name;
      const baseNativeId = encodeURIComponent(JSON.stringify(["antigravity-native", parent.parentNativeId, childId]));
      const nativeAgentId = parent.ownerSessionId === session.id
        ? baseNativeId
        : encodeURIComponent(parent.ownerSessionId) + "|" + baseNativeId;
      const peek = livePeeks.get(name);
      members.push({
        name,
        childId,
        nativeAgentId,
        ownerSessionId: parent.ownerSessionId,
        parentNativeId: parent.parentNativeId,
        conversationId: typeof entry.conversation_id === "string" && SAFE_ID.test(entry.conversation_id) ? entry.conversation_id : null,
        role: cleanText(entry.role || "worker", 32) || "worker",
        isMonitor: /^monitor(?:-\d+)?$/.test(name),
        model: cleanText(entry.applied_model || entry.model || entry.desired_model || "", 120) || null,
        workspaceMode: cleanText(entry.workspace_mode || "inherit", 32) || "inherit",
        state,
        wakeMode: wakeMode || null,
        killed: entry.killed === true,
        task: planTasks[name] || "",
        postCount: agentPosts.length,
        postedDone,
        lastReadSeq: Number.isSafeInteger(entry.last_read_seq) ? entry.last_read_seq : 0,
        lastPostSeq: lastPost ? lastPost.seq : 0,
        lastPostTime: lastPost ? lastPost.time : null,
        lastPostSummary: lastPost ? lastPost.summary : "",
        liveStep: state === "running" && peek?.step ? peek.step : "",
      });
    }

    const activeWorkers = members.filter((m) => m.state === "running");
    const nonMonitor = members.filter((m) => !m.isMonitor);
    const doneCount = members.filter((m) => m.state === "done").length;
    const allWorkDone = swarmDone || (nonMonitor.length > 0 && nonMonitor.every((m) => m.state === "done" || m.state === "killed"));
    const status = activeWorkers.length > 0 || (parent.hasLiveMessage && !allWorkDone)
      ? "running"
      : allWorkDone
        ? "completed"
        : members.some((m) => m.state === "waiting")
          ? "waiting"
          : "idle";

    const posts = allPosts.length > MAX_BOARD_POSTS ? allPosts.slice(-MAX_BOARD_POSTS) : allPosts;
    const title = cleanText(membersMeta.data?.title || planGoal?.title || "Swarm 协作", 160);
    const updatedAt = latestMtimeMs ? new Date(latestMtimeMs).toISOString() : new Date().toISOString();
    const revision = `${parent.parentNativeId}:${headSeq}:${status}:${members.map((m) => `${m.name}=${m.state}:${m.lastPostSeq}:${m.liveStep}`).join(",")}:${Math.floor(latestMtimeMs)}`;

    return {
      available: true,
      sessionId: session.id,
      ownerSessionId: parent.ownerSessionId,
      parentNativeId: parent.parentNativeId,
      messageIds: parent.messageIds,
      title,
      status,
      active: status === "running",
      createdAt: typeof swarmMeta.data?.created_at === "string" ? swarmMeta.data.created_at : null,
      updatedAt,
      revision,
      goal: planGoal,
      threads: planThreads,
      coordinator: coordinatorInfo,
      members,
      counts: {
        total: members.length,
        running: activeWorkers.length,
        done: doneCount,
        waiting: members.filter((m) => m.state === "waiting" || m.state === "idle").length,
        killed: members.filter((m) => m.state === "killed").length,
        posts: allPosts.length,
      },
      headSeq,
      posts,
      postsTruncated: boardTruncated || allPosts.length > MAX_BOARD_POSTS,
    };
  }

  async function findSwarmFallback(relay, sessionId, childId) {
    if (!childId.startsWith("swarm:")) return null;
    const memberName = childId.slice(6);
    if (!SAFE_SWARM_NAME.test(memberName) || memberName === "coordinator") return null;
    const { parents } = collectAntigravityParents(relay, sessionId);
    for (const parent of parents) {
      const found = await locateSwarmDir(parent.parentNativeId);
      if (!found) continue;
      const membersMeta = await readJsonOptional(path.join(found.swarmDir, "members.json"));
      const rawMembers = membersMeta.data?.members;
      if (!rawMembers || typeof rawMembers !== "object" || !Object.prototype.hasOwnProperty.call(rawMembers, memberName)) continue;
      const entry = rawMembers[memberName];
      return {
        source: "antigravity-native",
        engine: "antigravity",
        parentNativeId: parent.parentNativeId,
        model: cleanText(entry?.applied_model || entry?.model || entry?.desired_model || "", 120) || null,
        prompt: null,
        lastStatus: entry?.killed ? "killed" : (entry?.wake_mode === "working" ? "running" : "idle"),
        lastMessage: null,
        title: memberName,
      };
    }
    return null;
  }

  async function readForSession(relay, sessionId, childId) {
    if (typeof childId !== "string" || !childId || childId.length > 256) {
      throw fail(400, "invalid_child_id");
    }
    let observed;
    try {
      observed = findObservedChild(relay, sessionId, childId);
    } catch (err) {
      if (err && err.code === "native_agent_not_found") {
        observed = await findSwarmFallback(relay, sessionId, childId);
      }
      if (!observed) throw err;
    }
    if (observed.source === "codex-native") return readCodexActivity(observed, childId);
    if (observed.source === "antigravity-native") return readAntigravityActivity(observed, childId);
    const timeline = [];
    if (observed.lastMessage) {
      timeline.push({
        id: `claude-result-${childId}`,
        kind: "message",
        title: "返回结果",
        text: cleanText(observed.lastMessage, MAX_TEXT),
        isFinal: true,
        status: observed.lastStatus === "failed" ? "failed" : "completed",
        timestamp: null,
      });
    }
    return {
      childId,
      source: observed.source,
      available: timeline.length > 0 || Boolean(observed.prompt),
      model: observed.model || null,
      prompt: observed.prompt || null,
      usage: null,
      counts: { thoughts: 0, tools: 0, messages: timeline.length },
      timeline,
      truncated: false,
      updatedAt: new Date().toISOString(),
    };
  }

  return { readForSession, readSwarmForSession, parseCodexRollout, parseAntigravityTranscript };
}

module.exports = { createNativeAgentActivity, parseCodexRollout, parseAntigravityTranscript };
