"use strict";

const crypto = require("node:crypto");
const { MAX_IMAGE_FILE, MAX_IMAGE_TOTAL, MAX_IMAGE_COUNT } = require("./attachments");
const { BROWSER_NAME, canonicalMcpNames } = require("./browser-identity");
const own = (value, key) => Object.prototype.hasOwnProperty.call(value || {}, key);
const IMAGE_MIME = new Set(["image/png", "image/jpeg", "image/webp"]);
const identity = value => typeof value === "string" && value.length > 0 && value.length <= 160
  && !/[\x00-\x1f\x7f]/.test(value) && !["__proto__", "constructor", "prototype"].includes(value);
const fail = (statusCode, message) => Object.assign(new Error(message), { statusCode });

function capabilityRequirements(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)
    || Object.keys(value).some(key => key !== "skillNames" && key !== "mcpServerNames")) {
    throw fail(400, "requirements 必须是步骤所需的 Skill / MCP 名单");
  }
  const names = (key) => {
    if (!own(value, key)) return [];
    const entries = value[key];
    if (!Array.isArray(entries) || entries.length > 30
      || entries.some(name => typeof name !== "string" || !name.trim() || name.length > 200 || /[\x00-\x1f\x7f]/.test(name))) {
      throw fail(400, key + " 名单无效");
    }
    return [...new Set(entries.map(name => name.trim()))];
  };
  return { skillNames: names("skillNames"), mcpServerNames: canonicalMcpNames(names("mcpServerNames")) };
}

function checkCapabilityRequirements(relay, required, scope) {
  if (!required.skillNames.length && !required.mcpServerNames.length) return;
  if (!relay.resolveIntegrations) throw fail(400, "当前后端尚未接通 Skill / MCP 调用");
  const protocol = relay._protocol(scope.engine);
  if (protocol === "pi-sdk" && required.mcpServerNames.length) throw fail(400, "当前 Pi 受控执行组件尚不支持 MCP 扩展");
  if (!scope.sessionId && canonicalMcpNames(required.mcpServerNames).includes(BROWSER_NAME)) throw fail(400, "独立团队会话没有绑定受管浏览器");
  const resolved = relay.resolveIntegrations(required, scope);
  if (protocol === "codex" && resolved.unsupportedCodexServers?.length) {
    throw fail(400, "所选 MCP 不支持 Codex：" + resolved.unsupportedCodexServers.join("、"));
  }
}

// Selections tell the receiver where the source material came from. Only an
// actual structured tool event is evidence of a call. Neither grants access.
function capabilityEvidence(task, reply) {
  const selected = task?.input || reply?.selectedCapabilities || {};
  const selectedSkills = (selected.skillNames || []).slice(0, 30);
  const selectedMcp = (selected.mcpServerNames || []).slice(0, 30);
  const readSkillNames = Array.isArray(reply?.usedSkillNames)
    ? reply.usedSkillNames.filter(name => typeof name === "string" && name.length <= 200).slice(0, 30) : [];
  const calls = (reply?.execution?.items || []).filter(item => item && typeof item.server === "string" && typeof item.tool === "string")
    .slice(-20).map(item => ({ server: item.server.slice(0, 200), tool: item.tool.slice(0, 200), status: item.status || "unknown" }));
  return selectedSkills.length || selectedMcp.length || calls.length || readSkillNames.length
    ? { selected: { skillNames: selectedSkills, mcpServerNames: selectedMcp }, calls, ...(readSkillNames.length ? { readSkillNames } : {}) } : null;
}

function imageAttachmentIds(value, label) {
  if (!Array.isArray(value) || value.length > MAX_IMAGE_COUNT * 4) throw fail(400, `${label}格式或数量无效`);
  const out = [];
  for (const attachment of value) {
    const id = typeof attachment === "string" ? attachment : attachment && attachment.id;
    if (!identity(id)) throw fail(400, `${label}包含无效附件身份`);
    if (!out.includes(id)) out.push(id);
  }
  return out;
}

function requestBeforeReply(session, sourceIndex) {
  const messages = session.messages || [];
  for (let index = sourceIndex - 1; index >= 0; index--) {
    const message = messages[index];
    if (!message || message.kind === "native_command") continue;
    if (message.role === "user" || isHandoffMessage(message)) return message;
    if (message.role === "agent") break;
  }
  return null;
}

// This is a read-only selection plan. The root relay owns copying validated
// bytes into a new target attachment and freezing the accepted task input.
function planHandoffImages(options = {}) {
  const { session, sourceMessageId, sourceTask, files } = options;
  const allowIncomplete = options.allowIncompleteSource === true;
  if (!session || !identity(session.id) || !identity(sourceMessageId)) throw fail(400, "图片交接来源无效");
  const matches = (session.messages || []).map((message, index) => ({ message, index })).filter(entry => entry.message?.id === sourceMessageId);
  const validStatus = m => m.status === "completed"
    || (allowIncomplete && ["failed", "interrupted"].includes(m.status) && m.executionEnded === true && session.stopState !== "unconfirmed");
  if (matches.length !== 1 || matches[0].message.role !== "agent" || !validStatus(matches[0].message)
    || matches[0].message.kind === "native_command") throw fail(400, "请选择一条已完成的智能体回复作为图片交接来源");
  const source = matches[0].message, request = requestBeforeReply(session, matches[0].index);
  const explicit = own(options, "imageAttachmentIds");
  const selected = explicit ? imageAttachmentIds(options.imageAttachmentIds, "选定图片") : null;
  const requestIds = imageAttachmentIds(request?.attachments || [], "来源请求附件");
  const replyIds = imageAttachmentIds(source.attachments || [], "来源回复附件");
  const draftIds = imageAttachmentIds(session.draftAttachments || [], "当前选定附件");
  const frozenAttachmentIds = sourceTask && sourceTask.input && own(sourceTask.input, "attachments")
    ? imageAttachmentIds(sourceTask.input.attachments, "来源任务附件") : [];
  // `send` merges explicit references with attachments before building the
  // actual native input. Preserve that same accepted request evidence here.
  const frozenReferenceIds = Array.isArray(sourceTask?.input?.references)
    ? imageAttachmentIds(sourceTask.input.references.map(reference => typeof reference === "string" ? reference : reference?.id).filter(Boolean), "来源任务引用") : [];
  const frozenIds = [...new Set([...frozenAttachmentIds, ...frozenReferenceIds])];
  const potentialImage = ids => ids.some(attachmentId => {
    const record = files && typeof files.get === "function" ? files.get(attachmentId) : null;
    if (record) return record.kind === "image";
    const known = [...(request?.attachments || []), ...(source.attachments || [])].find(attachment => attachment?.id === attachmentId);
    return !known || !["text", "file"].includes(known.kind);
  });
  const sourceImageNeeded = !explicit ? potentialImage([...requestIds, ...frozenIds])
    : selected.some(attachmentId => requestIds.includes(attachmentId) || frozenIds.includes(attachmentId));
  let sourceTaskId = null, taskIds = null;
  // Explicitly choosing no image is valid even for old replies whose task was
  // removed. It never silently falls back to draft or historical attachments.
  if (sourceImageNeeded && (source.taskId != null || sourceTask != null)) {
    const validTaskStatus = sourceTask && (sourceTask.status === "completed"
      || (allowIncomplete && ["failed", "interrupted"].includes(sourceTask.status) && sourceTask.executionEnded === true));
    if (!identity(source.taskId) || !sourceTask || sourceTask.id !== source.taskId || sourceTask.sessionId !== session.id
      || sourceTask.responseMessageId !== source.id || !validTaskStatus
      || sourceTask.input?.sessionId != null && sourceTask.input.sessionId !== session.id
      || sourceTask.input?.engine != null && source.engine && sourceTask.input.engine !== source.engine) {
      throw fail(409, "图片交接的来源任务与回复不一致，请重新选择或明确不附图片");
    }
    sourceTaskId = sourceTask.id;
    taskIds = frozenIds;
  }
  const sourceIds = taskIds || requestIds;
  const allowed = new Set([...sourceIds, ...replyIds, ...draftIds]);
  const chosen = selected || sourceIds, images = [], candidates = [], seenContent = new Set();
  let totalBytes = 0;
  for (const attachmentId of chosen) {
    if (explicit && !allowed.has(attachmentId)) throw fail(403, "选定图片不属于来源请求、来源回复或当前明确选中的附件");
    const record = files && typeof files.get === "function" ? files.get(attachmentId) : null;
    const declared = [...(request?.attachments || []), ...(source.attachments || [])].find(attachment => attachment?.id === attachmentId);
    if (!explicit && (["text", "file"].includes(record?.kind) && declared?.kind !== "image" || !record && ["text", "file"].includes(declared?.kind))) continue;
    if (!record || record.id !== attachmentId || record.sessionId !== session.id) throw fail(403, "图片附件不属于交接来源会话或已不可用");
    if (record.kind !== "image") {
      if (explicit) throw fail(400, "图片交接只接受选定的图片附件");
      continue;
    }
    if (!IMAGE_MIME.has(record.mime) || !Number.isSafeInteger(record.bytes) || record.bytes < 1 || record.bytes > MAX_IMAGE_FILE) {
      throw fail(400, "图片附件格式、大小或记录无效");
    }
    const before = { id: record.id, sessionId: record.sessionId, kind: record.kind, mime: record.mime, bytes: record.bytes, name: record.name };
    if (typeof files.readImageForTransfer !== "function") throw fail(501, "当前附件组件尚不支持安全图片交接");
    const read = files.readImageForTransfer(attachmentId, session.id);
    const after = files.get(attachmentId);
    if (!read || !Buffer.isBuffer(read.buffer) || read.buffer.length !== before.bytes || read.id !== attachmentId
      || read.kind !== "image" || read.mime !== before.mime || !after || after.id !== attachmentId || after.sessionId !== session.id
      || after.kind !== before.kind || after.mime !== before.mime || after.bytes !== before.bytes || after.name !== before.name) {
      throw fail(409, "读取图片期间附件内容或归属已变化，请重新确认");
    }
    const sha256 = crypto.createHash("sha256").update(read.buffer).digest("hex");
    if (read.sha256 != null && read.sha256 !== sha256) throw fail(409, "图片内容版本校验失败");
    const origin = Object.freeze({ sessionId: session.id,
      messageId: requestIds.includes(attachmentId) ? request?.id || null : replyIds.includes(attachmentId) ? source.id : null,
      taskId: taskIds?.includes(attachmentId) ? sourceTaskId : null,
      kind: taskIds?.includes(attachmentId) ? "source-task" : requestIds.includes(attachmentId) ? "source-request"
        : replyIds.includes(attachmentId) ? "source-reply" : "explicit-draft-selection" });
    const candidate = { id: attachmentId, name: String(before.name || "image").slice(0, 180), mime: before.mime, bytes: read.buffer.length, sha256,
      sourceSessionId: session.id, sourceMessageId: source.id, sourceTaskId, requestMessageId: request?.id || null, origin };
    candidates.push(candidate);
    const key = `${candidate.mime}:${sha256}`;
    if (seenContent.has(key)) continue;
    seenContent.add(key); totalBytes += candidate.bytes;
    if (images.length >= MAX_IMAGE_COUNT || totalBytes > MAX_IMAGE_TOTAL) throw fail(400, "交接图片超出数量或总大小限制");
    images.push(Object.freeze(candidate));
  }
  const binding = { version: 1, sourceSessionId: session.id, sourceMessageId: source.id, sourceTaskId,
    requestMessageId: request?.id || null, selectionMode: explicit ? "explicit" : sourceTaskId ? "source-task" : "source-request", candidates };
  const selectionDigest = crypto.createHash("sha256").update(JSON.stringify(binding)).digest("hex");
  if (own(options, "imageSelectionDigest") && (!/^[a-f0-9]{64}$/.test(options.imageSelectionDigest || "") || options.imageSelectionDigest !== selectionDigest)) {
    throw fail(/^[a-f0-9]{64}$/.test(options.imageSelectionDigest || "") ? 409 : 400, "交接图片选择或内容版本已变化，请重新预览");
  }
  return Object.freeze({ sourceSessionId: session.id, sourceMessageId: source.id, sourceTaskId, requestMessageId: request?.id || null,
    selectionMode: binding.selectionMode, selectionDigest, totalBytes, deduplicatedCount: candidates.length - images.length,
    attachmentIds: Object.freeze(images.map(image => image.id)), images: Object.freeze(images) });
}

function otherEngine(engine) {
  return engine === "grok" ? "codex" : "grok";
}

function engineLabel(engine) {
  return engine === "grok" ? "Grok" : engine === "codex" ? "Codex" : String(engine || "智能体");
}

function collectFileRefs(msg) {
  const paths = [];
  const seen = new Set();
  const add = (p) => {
    const s = String(p || "").trim();
    if (!s || seen.has(s)) return;
    seen.add(s);
    paths.push(s);
  };
  const exec = msg && msg.execution;
  for (const item of (exec && exec.items) || []) {
    for (const r of item.reads || []) add(r.path);
    for (const f of item.files || []) add(f.path);
    for (const l of item.locations || []) add(l.path);
    for (const d of item.diffs || []) add(d.path);
  }
  for (const a of (msg && msg.approvals) || []) {
    for (const f of a.files || []) add(f);
  }
  return paths;
}

function isHandoffMessage(m) {
  return Boolean(m && (m.role === "handoff" || m.kind === "handoff"));
}

function firstUserTask(session) {
  if (session && session.originalTask) return session.originalTask;
  const msg = ((session && session.messages) || []).find((m) => m.role === "user" && m.kind !== "native_command" && !isHandoffMessage(m));
  return (msg && msg.text) || "";
}

function followUpUserNotes(session, sourceMessageId) {
  const messages = (session && session.messages) || [];
  const end = messages.findIndex((m) => m && m.id === sourceMessageId);
  const before = end >= 0 ? messages.slice(0, end) : messages;
  const original = String(firstUserTask(session) || "").trim();
  const notes = [];
  let skippedOriginal = !original;
  for (const m of before) {
    if (!m || m.kind === "native_command" || isHandoffMessage(m) || m.role !== "user") continue;
    const text = String(m.text || "").trim();
    if (!text) continue;
    if (!skippedOriginal && text === original) {
      skippedOriginal = true;
      continue;
    }
    notes.push(text);
  }
  return notes;
}

function buildHandoffText({ originalTask, extraNotes, extraText, sourceEngine, sourceText, project, fileRefs }) {
  const lines = ["原始任务：", originalTask || "(无)", ""];
  const notes = [];
  for (const n of extraNotes || []) {
    const s = String(n || "").trim();
    if (s) notes.push(s);
  }
  const extra = extraText ? String(extraText).trim() : "";
  if (extra) notes.push(extra);
  if (notes.length) {
    lines.push("本轮补充要求：");
    notes.forEach((n, i) => lines.push(`${i + 1}. ${n}`));
    lines.push("");
  }
  lines.push(`选中回复（${engineLabel(sourceEngine)}）：`);
  lines.push(sourceText || "(空)");
  lines.push("");
  lines.push("项目路径：");
  lines.push(project || "(无)");
  if (fileRefs && fileRefs.length) {
    lines.push("");
    lines.push("相关文件：");
    for (const p of fileRefs) lines.push(p);
  }
  return lines.join("\n");
}

module.exports = {
  capabilityRequirements,
  checkCapabilityRequirements,
  capabilityEvidence,
  otherEngine,
  engineLabel,
  collectFileRefs,
  isHandoffMessage,
  firstUserTask,
  followUpUserNotes,
  buildHandoffText,
  planHandoffImages,
};
