"use strict";

// Pure format projection only. The caller owns safe file access, source identity,
// byte limits and disk indexes. Never import a CLI/SDK or create a session here.
const path = require("node:path");
const crypto = require("node:crypto");
const str = value => typeof value === "string" ? value : "";
const hash = value => crypto.createHash("sha256").update(str(value)).digest("hex");
function stamp(value) {
  const n = typeof value === "number" ? value : typeof value === "string" ? Date.parse(value) : NaN;
  const date = new Date(n);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}
function project(value) {
  return typeof value === "string" && path.isAbsolute(value) && !value.includes("\0") && !/^[\\/]{2}/.test(value) ? path.normalize(value) : null;
}
function content(value, separator = "\n") {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  return value.filter(part => part?.type === "text" && typeof part.text === "string").map(part => part.text).join(separator);
}
function title(value) { return str(value).replace(/[\u0000-\u001f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 120); }
function realUser(message) {
  if (message?.role !== "user") return false;
  const origin = message.origin;
  if (!origin) return true; // Legacy user messages have no origin.
  return origin.kind === "user" || ["skill_activation", "plugin_command"].includes(origin.kind) && origin.trigger === "user-slash";
}
function visibleMessage(message) {
  return message && (message.role === "assistant" || message.role === "user" && realUser(message));
}
function parsePiMetadata(rows) {
  const header = rows.find(row => row?.type === "session" && typeof row.id === "string");
  if (!header) return null;
  let name;
  for (const row of rows) if (row?.type === "session_info") name = title(row.name);
  const first = rows.find(row => row?.type === "message" && row.message?.role === "user");
  return { nativeId: header.id, project: project(header.cwd), createdAt: stamp(header.timestamp),
    title: name || title(content(first?.message?.content)), titleSource: name ? "native-summary" : "canonical-user", model: null, format: "pi" };
}
function parseKimi2Metadata(meta, nativeId) {
  if (!meta || typeof meta !== "object" || Array.isArray(meta) || typeof nativeId !== "string" || !nativeId) return null;
  const cwd = [meta.cwd, meta.workDir, meta.custom?.cwd].find(value => typeof value === "string" && value.length > 0);
  return { nativeId, project: project(cwd), createdAt: stamp(meta.createdAt), updatedAt: stamp(meta.updatedAt),
    title: title(meta.title) || title(meta.lastPrompt), titleSource: title(meta.title) ? "native-summary" : "canonical-user", model: null,
    format: "kimi2", archived: meta.archived === true };
}
function unwrapCursorUserText(raw) {
  const s = str(raw);
  const m = /<user_query>\s*([\s\S]*?)\s*<\/user_query>/i.exec(s);
  return (m ? m[1] : s).trim();
}
function cleanAntigravityUserText(raw) {
  const s = str(raw);
  const m = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i.exec(s);
  if (m) return m[1].trim();
  return s
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, "")
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, "")
    .trim();
}
function normalizeAgyStamp(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  const trimmed = value.trim();
  if (/^0001-01-01/.test(trimmed)) return null;
  const normalized = trimmed.replace(" ", "T").replace(/(\.\d{3})\d+/, "$1");
  return stamp(normalized) || stamp(trimmed);
}
function parseCursorMetadata(rows, nativeId, projectPath) {
  if (typeof nativeId !== "string" || !nativeId) return null;
  let firstUser = "", hasAnyMessage = false;
  for (const row of rows) {
    if (!row || (row.role !== "user" && row.role !== "assistant")) continue;
    const rawText = content(row.message?.content ?? row.content);
    const cleaned = row.role === "user" ? unwrapCursorUserText(rawText) : rawText.trim();
    if (!cleaned) continue;
    hasAnyMessage = true;
    if (row.role === "user" && !firstUser) { firstUser = cleaned; break; }
  }
  if (!hasAnyMessage) return null;
  return {
    nativeId, project: project(projectPath), createdAt: null,
    title: title(firstUser), titleSource: firstUser ? "canonical-user" : "unavailable",
    model: null, format: "cursor",
  };
}
function parseAntigravityMetadata(rows, nativeId, summary) {
  if (typeof nativeId !== "string" || !nativeId) return null;
  let firstUser = "", firstStamp = null, lastStamp = null;
  for (const row of Array.isArray(rows) ? rows : []) {
    const t = normalizeAgyStamp(row?.created_at);
    if (t && !firstStamp) firstStamp = t;
    if (t && (!lastStamp || t > lastStamp)) lastStamp = t;
    if (!firstUser && row?.type === "USER_INPUT" && typeof row.content === "string") {
      firstUser = cleanAntigravityUserText(row.content);
    }
  }
  const summaryTitle = title(summary?.title);
  const summaryPreview = title(summary?.preview);
  const resolvedTitle = summaryTitle || summaryPreview || title(firstUser);
  const titleSource = summaryTitle ? "native-summary" : (summaryPreview || firstUser) ? "canonical-user" : "unavailable";
  return {
    nativeId,
    project: project(summary?.project || null),
    createdAt: firstStamp || null,
    updatedAt: normalizeAgyStamp(summary?.updatedAt) || lastStamp || null,
    title: resolvedTitle,
    titleSource,
    model: null,
    format: "antigravity",
  };
}
function extractAdditional(row, context, descriptor) {
  if (context.format === "pi" || context.engine === "pi") {
    if (row?.type !== "message" || !["user", "assistant"].includes(row.message?.role)) return null;
    const text = content(row.message.content);
    return text ? { role: row.message.role === "assistant" ? "agent" : "user", text,
      createdAt: stamp(row.timestamp || row.message.timestamp), model: str(row.message.model) || null } : null;
  }
  if (context.format === "cursor" || context.engine === "cursor") {
    if (!row || !["user", "assistant"].includes(row.role)) return null;
    const rawText = content(row.message?.content ?? row.content);
    const text = row.role === "user" ? unwrapCursorUserText(rawText) : rawText.trim();
    return text ? { role: row.role === "assistant" ? "agent" : "user", text,
      createdAt: stamp(row.timestamp), model: str(row.model || row.message?.model) || null } : null;
  }
  if (context.format === "antigravity" || context.engine === "antigravity") {
    if (!row || typeof row.content !== "string") return null;
    if (row.type === "USER_INPUT") {
      const text = cleanAntigravityUserText(row.content);
      return text ? { role: "user", text, createdAt: normalizeAgyStamp(row.created_at), model: null } : null;
    }
    if (row.type === "PLANNER_RESPONSE") {
      const text = row.content.trim();
      return text ? { role: "agent", text, createdAt: normalizeAgyStamp(row.created_at), model: null } : null;
    }
    return null;
  }
  if (context.format !== "kimi2") return null;
  if (descriptor?.kind === "kimi2-step") {
    const event = row?.type === "context.append_loop_event" && row.event;
    if (!event || event.type !== "content.part" || hash(event.stepUuid) !== descriptor.stepHash || event.part?.type !== "text" || typeof event.part.text !== "string") return null;
    return event.part.text ? { role: "agent", text: event.part.text, createdAt: stamp(row.time), model: null } : null;
  }
  if (row?.type !== "context.append_message" || !visibleMessage(row.message)) return null;
  const text = content(row.message.content, "");
  return text ? { role: row.message.role === "assistant" ? "agent" : "user", text, createdAt: stamp(row.time), model: null } : null;
}

function createAdditionalReducer(context, tools) {
  const format = context.format || (["pi", "cursor", "antigravity"].includes(context.engine) ? context.engine : null);
  if (!["pi", "kimi2", "cursor", "antigravity"].includes(format)) return null;
  const { messages, turns, nodes } = tools;
  const partial = reason => tools.markPartial(reason);
  function entry(value, location, extra) {
    return { start: location.start, end: location.end, role: value.role, totalChars: value.text.length, ...extra };
  }
  if (format === "cursor" || format === "antigravity") {
    return {
      async consume(row, location) {
        const value = extractAdditional(row, { ...context, format });
        if (value) await messages.push(entry(value, location, { kind: format }));
      },
      async finish() {},
    };
  }
  if (format === "pi") {
    let headerSeen = false, leafId = null;
    return {
      async consume(row, location) {
        if (row.type === "session") {
          headerSeen = true;
          if (row.id !== context.nativeId || project(row.cwd) !== project(context.project)) {
            throw Object.assign(new Error("native_history_identity_changed"), { statusCode: 409, code: "native_history_identity_changed" });
          }
          if (row.version !== 3) partial("pi_session_version");
          return;
        }
        if (typeof row.id !== "string" || !row.id || !(row.parentId === null || typeof row.parentId === "string")) {
          partial("pi_entry_identity"); return;
        }
        const value = extractAdditional(row, { ...context, format });
        if (["compaction", "branch_summary"].includes(row.type)) partial("pi_context_projection");
        await nodes.put(row.id, row.parentId, { start: location.start, end: location.end,
          totalChars: value?.text.length || 0, role: value?.role || "user", visible: Boolean(value), kind: "pi" });
        leafId = row.id;
      },
      async finish() {
        if (!headerSeen) partial("pi_header_missing");
        await nodes.selectLatestBranch(messages, { leafId });
      },
    };
  }

  // Stage one indexes only physical line links. agent.switched points to an
  // earlier branch/line; no abandoned branch body is copied into the index.
  let previous = null, leafId = null, lineFallback = 0, currentBranch = "main", fromLine = 1;
  const branches = new Map(), pairedUndo = new Set();
  let protocolSeen = false;
  async function consume(row, location) {
    const line = location.line || ++lineFallback;
    if (!Number.isSafeInteger(location.line)) partial("kimi2_physical_line_unknown");
    if (row.type === "metadata") {
      protocolSeen = true;
      if (!["1.0", "1.1", "1.2", "1.3", "1.4", "1.5"].includes(row.protocol_version)) partial("kimi2_wire_version");
    }
    let parent = previous;
    if (row.type === "agent.switched") {
      branches.set(currentBranch, { from: fromLine, to: line });
      const base = row.base, owner = base && branches.get(base.branch);
      if (typeof row.branch !== "string" || !row.branch || branches.has(row.branch)
          || !owner || !Number.isSafeInteger(base.line) || base.line < 0 || base.line >= line
          || base.line !== 0 && (base.line < owner.from || base.line > owner.to)) {
        partial("kimi2_branch_invalid"); parent = null;
      } else {
        parent = base.line === 0 ? null : `line:${base.line}`;
        if (Number.isSafeInteger(row.legacyUndoLine)) pairedUndo.add(row.legacyUndoLine);
      }
      currentBranch = str(row.branch) || `invalid:${line}`; fromLine = line + 1;
    }
    const id = `line:${line}`;
    await nodes.put(id, parent, { start: location.start, end: location.end, line, totalChars: 0, role: "user", visible: false });
    previous = id; leafId = id;
  }

  async function finish() {
    if (!protocolSeen) partial("kimi2_wire_metadata_missing");
    if (!nodes.chain || !tools.readRows) throw new Error("native_history_additional_index_hooks_required");
    const open = new Map();
    function resetSteps() { open.clear(); }
    async function appendVisible(row, location) {
      if (row.message?.role === "user" && realUser(row.message)) await turns.push(messages.count);
      const value = extractAdditional(row, { ...context, format });
      if (value) await messages.push(entry(value, location, { kind: "kimi2-message" }));
    }
    async function replay(row, location) {
      if (row.type === "agent.switched" || row.type === "context.undone" || row.type === "context.undo" && pairedUndo.has(location.line)) return;
      if (row.type === "context.append_message") { await appendVisible(row, location); return; }
      if (row.type === "context.undo") {
        if (!Number.isSafeInteger(row.count) || row.count < 0) { partial("kimi2_undo_invalid"); return; }
        if (!row.count) return;
        if (turns.count) {
          const keepTurns = Math.max(0, turns.count - row.count), keepMessages = await turns.get(keepTurns);
          await messages.truncate(keepMessages); await turns.truncate(keepTurns);
        }
        resetSteps(); return;
      }
      if (row.type === "context.clear") {
        await messages.truncate(0); await turns.truncate(0); resetSteps(); return;
      }
      if (row.type === "context.apply_compaction") {
        // A transcript view keeps the original visible exchanges. Compaction's
        // model-context replacement/kept-tail is not falsely reconstructed.
        partial("kimi2_compaction_context"); await turns.truncate(0); resetSteps(); return;
      }
      if (row.type !== "context.append_loop_event") return;
      const event = row.event;
      if (event?.type === "step.begin") {
        if (typeof event.uuid !== "string" || open.has(event.uuid) || open.size >= 10000) { partial("kimi2_step_identity"); return; }
        open.set(event.uuid, { index: null, location, totalChars: 0 }); return;
      }
      if (event?.type === "step.end") { open.delete(event.uuid); return; }
      if (event?.type !== "content.part" || event.part?.type !== "text") return;
      const active = open.get(event.stepUuid), stepHash = hash(event.stepUuid);
      if (!active) { partial("kimi2_step_missing"); return; }
      const value = extractAdditional(row, { ...context, format }, { kind: "kimi2-step", stepHash });
      if (!value) return;
      if (active.index !== null && active.index === messages.count - 1) {
        active.totalChars += value.text.length;
        await messages.replaceTail({ start: active.location.start, end: location.end, role: "agent", totalChars: active.totalChars, kind: "kimi2-step", stepHash });
      } else {
        // Concurrent steps retain their actual event order as separate spans.
        active.index = messages.count; active.location = location; active.totalChars = value.text.length;
        await messages.push(entry(value, location, { kind: "kimi2-step", stepHash }));
      }
    }
    for await (const location of nodes.chain({ leafId, includeInvisible: true })) await tools.readRows(location, replay);
  }
  return { consume, finish };
}

module.exports = { parsePiMetadata, parseKimi2Metadata, parseCursorMetadata, parseAntigravityMetadata, normalizeAgyStamp, createAdditionalReducer, extractAdditional };
