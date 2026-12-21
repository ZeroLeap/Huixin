"use strict";

const crypto = require("crypto");
const path = require("path");
const groupAddress = require("../../v05/js/group-address");
const { maskSlashCode } = require("./commands");
const { messageResultText } = require("./message-result");

const DEFAULT_FREE_MAX_TURNS = 6;
const MIN_FREE_MAX_TURNS = 1;
const MAX_FREE_MAX_TURNS = 20;
// Only the server can mark the original text and selection. Role preparation
// can prefix the text and pick a default engine before queue and image intake.
const SPACE_SUBMISSION = Symbol("submitted space input");

// null means plain text. An empty task still needs the normal command error.
function parseSwarmTask(text) {
  const source = String(text ?? "");
  if (!source.includes("swarm")) return null;
  const leading = /^\s*[/／]swarm(?:\s|$)/.exec(source);
  if (leading) return source.slice(leading[0].length);
  // Only a standalone marker can opt an existing draft into Swarm. Match the
  // original line first so masking inline code cannot erase a trailing argument.
  const visible = maskSlashCode(source);
  for (const match of source.matchAll(/^[ \t]*[/／]swarm[ \t]*(?:\r\n?|\n|$)/gm)) {
    const end = match.index + match[0].length;
    if (visible.slice(match.index, end) !== match[0]) continue;
    return (source.slice(0, match.index) + source.slice(end)).trim();
  }
  return null;
}

function validateSwarmTask(argument) {
  if (!argument?.trim()) throw Object.assign(new Error("请在 /swarm 后输入要交给蜂群的任务"), { statusCode: 400, code: "COMMAND_INVALID" });
  if (argument.trim() === "board") throw Object.assign(new Error("请在启动该蜂群的 Antigravity CLI 终端中输入 /swarm board 查看实时看板"), { statusCode: 400, code: "COMMAND_INTERACTIVE_ONLY" });
}

function normalizeDirPath(projectPath) {
  const value = String(projectPath || "").trim().replace(/\\/g, "/");
  if (!value) return "";
  return path.posix.normalize(value).replace(/\/+$/, "").toLowerCase() || "/";
}

function clipText(str, max) {
  const s = String(str || "").replace(/\s+/g, " ").trim();
  if (!s || max <= 0) return "";
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function memberLabel(member) {
  if (!member) return "成员";
  return member.role ? `${member.name}（${member.role}）` : member.name;
}

function memberBriefSummary(member) {
  const raw = String((member && member.brief) || "").replace(/\s+/g, " ").trim();
  if (!raw) return "";
  return raw.length > 90 ? `${raw.slice(0, 89)}…` : raw;
}

function stripCodeForMentions(text) {
  let out = String(text || "");
  if (!out) return "";
  // Strip fenced code blocks and inline code so code annotations like @override do not trigger handoffs.
  out = out.replace(/```[\s\S]*?```/g, " ");
  out = out.replace(/~~~[\s\S]*?~~~/g, " ");
  out = out.replace(/`[^`\n]*`/g, " ");
  return out;
}

function escapeRegExp(str) {
  return String(str || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function parseMemberMentions(text, members, excludeMemberId = null) {
  if (!text || !Array.isArray(members) || !members.length) return [];
  const clean = stripCodeForMentions(text);
  if (!clean.includes("@")) return [];
  const candidates = members
    .filter((m) => m && typeof m.id === "string" && typeof m.name === "string" && m.name.trim())
    .slice()
    .sort((a, b) => b.name.trim().length - a.name.trim().length);
  const hits = [];
  const occupied = [];
  const overlaps = (start, end) => occupied.some(([a, b]) => start < b && end > a);
  for (const m of candidates) {
    const name = m.name.trim();
    const asciiTail = /[A-Za-z0-9_]$/.test(name);
    const pattern = new RegExp(`(^|[^A-Za-z0-9_@.-])@${escapeRegExp(name)}${asciiTail ? "(?![A-Za-z0-9_-])" : ""}`, "gi");
    let match;
    while ((match = pattern.exec(clean)) !== null) {
      const atStart = match.index + match[1].length;
      const end = atStart + 1 + name.length;
      if (overlaps(atStart, end)) continue;
      occupied.push([atStart, end]);
      if (excludeMemberId && m.id === excludeMemberId) continue;
      hits.push({ index: atStart, member: m });
    }
  }
  hits.sort((a, b) => a.index - b.index);
  const seen = new Set();
  const out = [];
  for (const hit of hits) {
    if (seen.has(hit.member.id)) continue;
    seen.add(hit.member.id);
    out.push(hit.member);
  }
  return out;
}

// A review status ("验收通过") alone is not a request. Accept a short release
// preface and explicit requests such as "请按约定的标准开始独立验收".
function isHandoffRequest(tail, invited, alias) {
  const body = tail.replace(/^(?:v?\d+(?:\.\d+)*\s*)?已(?:交工|交付|提交|完成|更新)[，,。]\s*(?=请|麻烦)/i, "");
  const request = /^(?:(?:请|麻烦)(?:你|您)?\s*|please\s+)/i.exec(body);
  // A nickname may be part of another team's name or a status update.
  // Only registered names retain the shorthand without a request word.
  if (alias && !request && !invited) return false;
  const action = body.slice(request?.[0].length || 0).replace(/^(?:先|再|重新)\s*/, "");
  const verb = /^(?:接(?:手|着|下|前端|后端)|负责|协助|配合|帮忙|继续|处理|复核|审查|检查|实现|修复|验证|确认|完成|跟进|推进|优化|调整|测试|看|查|改|补|修|写|做|跑|(?:take\s+over|review|implement|fix|check|verify|continue|handle)\b)/i.exec(action);
  if (verb) {
    if (request || invited) return true;
    const rest = action.slice(verb[0].length).trimStart();
    return !/^(?:了|完毕|完成|已|结果|结论|通过|未通过|失败|成功|结束|(?:completed?|done|passed|failed)\b)/i.test(rest);
  }
  if (!request && !invited) return false;
  return /^(?:按(?:照)?[^，,。；;！？!?\s不别勿停暂缓]{0,32}(?:标准|约定|红线|要求|清单))?(?:开始|进行)?(?:独立)?(?:验收|复审|复查|评审|审核|接力|返工|整改)/.test(action);
}

// Antigravity can keep an ACP prompt open while its workers run. A delta
// alone is not a message. Keep the entire sealed prefix for the Markdown
// parser so a split fence, quotation or example never becomes an assignment.
function antigravityPublicStage(job, params, text) {
  if (job.adapter?.antigravityTransport !== "native-acp") return;
  const update = params.update || {};
  const kind = update.sessionUpdate;
  const chunk = kind === "agent_message_chunk", whole = kind === "agent_message";
  const tool = kind === "tool_call" && typeof update.toolCallId === "string" && update.toolCallId;
  if (!chunk && !whole && !tool) return;
  if (!job.nativeId || (params.sessionId || update.sessionId) !== job.nativeId
      || (update.sessionId && update.sessionId !== job.nativeId)
      || (params.turnId && params.turnId !== job.turnId)
      || (params.turn?.id && params.turn.id !== job.turnId)
      || (update.attemptId && update.attemptId !== job.agentMsgId)
      || (update.turnId && update.turnId !== job.turnId)) {
    if (!tool) job.unscopedGroupReply = true;
    return;
  }
  if (!tool) {
    const content = update.content;
    if (!content?.text) return;
    if (content.type !== "text" || typeof content.text !== "string") {
      // The generic ACP projection can include a .text field even when its
      // source was not a public text block. Do not route from that projection.
      job.unscopedGroupReply = true;
      return;
    }
    if (whole && content.text !== text) return;
    if (chunk && !content.text.includes("\n")) return;
  }
  // Keep checking ownership even after a timeout. A late native terminal
  // can settle this same reply and dispatch its final instructions.
  if (job.acpReplayDetected || job.unscopedGroupReply || !job.ranTurn || job.stopRequested
      || job.awaitingConfirmation || job.finalizing || job.releasePromise || job.nativeCommand
      || job.adapter.promptInFlight === false) return;
  if (tool) {
    const seen = job.groupAcpTools ||= new Set();
    if (seen.has(tool)) return;
    seen.add(tool);
  }
  // Do not include the next paragraph when two arrive in one packet.
  const end = chunk ? Math.max(text.lastIndexOf("\n\n"), text.lastIndexOf("\n\r\n")) : text.length;
  const previous = job.groupAcpThrough || 0;
  if (end <= previous) return;
  job.groupAcpThrough = end;
  if (!/[@＠]/.test(text.slice(previous, end))) return;
  const prefix = text.slice(0, end).trimEnd();
  return { text: prefix, boundary: { from: previous, paragraph: chunk, ...antigravityHandoffFilter(job, prefix) } };
}

function antigravityHandoffFilter(job, text) {
  if (job.acpReplayDetected || job.unscopedGroupReply) return { blocked: true };
  // A load can replay a short instruction in tiny deltas. Match whole lines
  // individually, so an old mention cannot veto a new task in this reply.
  if (job.adapter?._lastLoadMethod !== "session/load" || !job.acpPriorReplay?.replies.length || !/[@＠]/.test(text)) return;
  if (!job.priorHandoffLines) {
    job.priorHandoffLines = new Set();
    for (const reply of job.acpPriorReplay.replies) {
      if (!/[@＠]/.test(reply)) continue;
      for (const line of reply.split("\n")) if (/[@＠]/.test(line)) job.priorHandoffLines.add(line.trim());
    }
  }
  const replayed = new Set(text.split("\n").map(line => line.trim()).filter(line => job.priorHandoffLines.has(line)));
  if (replayed.size) return { replayed };
}

function explicitMemberHandoffs(text, members, senderId, onAmbiguous, acpFilter) {
  if (acpFilter?.blocked || typeof text !== "string" || !/[@＠]/.test(text) || !Array.isArray(members)) return [];
  const byName = groupAddress.memberIndex({ members: members.filter(m => m?.id && m.name) }, { reply: true });
  byName.delete("全体成员");
  if (!byName.size) return [];
  const names = [...byName.keys()].sort((a, b) => b.length - a.length);
  const address = new RegExp("(^|(?:^|[，,。！!；;])\\s*(?:请|麻烦|交给|please)\\s*)@(" + names.map(escapeRegExp).join("|") + ")(?![A-Za-z0-9_-])", "gi");
  const handoffs = new Map();
  const isStage = acpFilter?.from != null;
  let fence = null, example = false, awaitingExample = false, offset = 0;
  for (const raw of text.split("\n")) {
    const source = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    // Earlier lines give us the Markdown context only. A later tool cannot
    // turn a previously unfinished line into a complete public instruction.
    const earlier = isStage && offset < acpFilter.from;
    offset += raw.length + 1;
    if (awaitingExample && source.trim()) { awaitingExample = false; example = true; }
    const delimiter = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(source);
    if (fence) {
      if (delimiter && delimiter[1][0] === fence[0] && delimiter[1].length >= fence.length && !delimiter[2].trim()) fence = null;
      continue;
    }
    if (delimiter) { fence = delimiter[1]; continue; }
    if (/^(?: {4}|\t|\s*>)/.test(source)) continue;
    let line = source.trim().replace(/^(?:[-*+]\s+|\d+[.)]\s+)/, "")
      .replace(/(`+)[^\n]*?\1|\*\*/g, value => value === "**" ? "" : value);
    if (!line) { example = false; continue; }
    if (/(?:示例|例子|模板|举例|例如|example|template)\s*[:：]\s*$/i.test(line)) { awaitingExample = true; continue; }
    if (example || earlier || !/[@＠]/.test(line) || acpFilter?.replayed?.has(source.trim())) continue;
    // Mirror markdown.js's exact mention chip. Only expose a whole member
    // token in backticks, never an example containing the instruction itself.
    // Keep offsets intact. Mask other spans with a non-space so a hidden
    // negation between "请" and "接手" cannot become a live instruction.
    let visible = line.replace(/＠/g, "@").replace(/(`+)([^\n]*?)\1/g, (span, ticks, code) => {
      const token = code.replace(/^ (.+) $/, "$1");
      return token.startsWith("@") && byName.has(token.slice(1).toLowerCase())
        ? token.padEnd(span.length) : "\uFFFC".repeat(span.length);
    });
    // Locate the end of Markdown emphasis only outside inline paths.
    if (visible.startsWith("__@")) {
      const close = visible.indexOf("__", 3);
      if (close >= 0) {
        line = line.slice(2, close) + line.slice(close + 2);
        visible = visible.slice(2, close) + visible.slice(close + 2);
      }
    }
    for (const match of visible.matchAll(address)) {
      const name = match[2].toLowerCase();
      const member = byName.get(name);
      if (member && (member.id === senderId || handoffs.has(member.id))) continue;
      const start = match.index + match[1].length;
      const end = match.index + match[0].length;
      const suffix = visible.slice(end).trimStart();
      const label = /^(?:（[^）\n]{1,48}）|\([^()\n]{1,48}\))/.exec(suffix);
      const labelStart = line.length - suffix.length;
      const note = label ? line.slice(labelStart + 1, labelStart + label[0].length - 1).replace(/`/g, "").trim().toLowerCase() : "";
      if (/(?:不要|不用|无需|请勿|禁止|暂停)/.test(note)) continue;
      const tail = suffix.slice(label?.[0].length || 0).replace(/^[\s，,:：、·-]+/, "");
      const alias = member?.name.trim().toLowerCase() !== name;
      if (!isHandoffRequest(tail, Boolean(match[1]), alias)) continue;
      // An in-progress ACP turn requires the explicit, standalone command
      // and an actual task. Shorthand and open checklists wait for the final.
      const body = line.slice(line.length - tail.length);
      if (isStage && (start !== 0 || !/^请\s*接手.*[\p{L}\p{N}]/u.test(body)
          || /[，,、；;：:（(]$/.test(body)
          || (acpFilter.paragraph && !/[。！？!?.]$/.test(body)))) continue;
      const qualifier = note && byName.get(names.find(key => note === key || note.startsWith(key + " ")));
      if (!member || (qualifier && qualifier.id !== member.id)) {
        onAmbiguous?.(match[2]);
        continue;
      }
      // Deduplicate by the task without the addressee, retaining inline filenames.
      const instruction = line.slice(start).replace(/^(`+) *([@＠][^`]+?) *\1/, "$2").trim();
      handoffs.set(member.id, { member, instruction, body });
    }
  }
  return [...handoffs.values()];
}

function extractMessageTouchedFiles(msg, artifactsMap, limit = 30) {
  const files = [];
  const seen = new Set();
  const add = (p) => {
    const rel = String(p || "").trim().replace(/\\/g, "/");
    if (!rel || seen.has(rel) || files.length >= limit) return;
    seen.add(rel);
    files.push(rel);
  };
  if (!msg) return files;
  if (Array.isArray(msg.artifacts) && artifactsMap) {
    for (const id of msg.artifacts) {
      const rec = artifactsMap[id];
      if (rec && (rec.relPath || rec.path)) add(rec.relPath || rec.path);
    }
  }
  const items = (msg.execution && Array.isArray(msg.execution.items)) ? msg.execution.items : [];
  for (const it of items) {
    if (!it || it.status === "failed" || it.isError) continue;
    if (Array.isArray(it.files)) {
      for (const f of it.files) if (f && (f.path || f.movePath)) add(f.movePath || f.path);
    }
    if (Array.isArray(it.diffs)) {
      for (const d of it.diffs) if (d && d.path) add(d.path);
    }
  }
  return files;
}

function collectRoundEditedFiles(session, roundId, artifactsMap) {
  if (!session || !Array.isArray(session.messages) || !roundId) return [];
  const files = [];
  const seen = new Set();
  for (const m of session.messages) {
    if (!m || m.role !== "agent" || !m.groupTurn || m.groupTurn.roundId !== roundId) continue;
    for (const rel of extractMessageTouchedFiles(m, artifactsMap, 30)) {
      if (seen.has(rel) || files.length >= 30) continue;
      seen.add(rel);
      files.push(rel);
    }
  }
  return files;
}

function collectRoundTeammateEdits(session, roundId, artifactsMap) {
  if (!session || !Array.isArray(session.messages) || !roundId) return [];
  const byWho = new Map();
  for (const m of session.messages) {
    if (!m || m.role !== "agent" || !m.groupTurn || m.groupTurn.roundId !== roundId) continue;
    const touched = extractMessageTouchedFiles(m, artifactsMap, 20);
    if (!touched.length) continue;
    const who = m.memberSnapshot && m.memberSnapshot.name
      ? (m.memberSnapshot.role ? `${m.memberSnapshot.name}（${m.memberSnapshot.role}）` : m.memberSnapshot.name)
      : (m.engine || "队友");
    if (!byWho.has(who)) byWho.set(who, []);
    const list = byWho.get(who);
    for (const rel of touched) {
      if (!list.includes(rel) && list.length < 20) list.push(rel);
    }
  }
  return [...byWho.entries()].map(([who, files]) => ({ who, files }));
}

function collectLiveDirectoryActivity({ jobs, sessions, spaces, currentSession, splitRoundId } = {}) {
  const curProject = normalizeDirPath(currentSession && currentSession.project);
  if (!curProject || !jobs) return [];
  const list = jobs instanceof Map ? [...jobs.values()] : Array.isArray(jobs) ? jobs : [];
  const peers = [];
  for (const otherJob of list) {
    if (!otherJob || !otherJob.sessionId) continue;
    if (currentSession && otherJob.sessionId === currentSession.id) continue;
    const otherSession = sessions && sessions[otherJob.sessionId] ? sessions[otherJob.sessionId] : null;
    if (!otherSession) continue;
    // Skip direct parent/child managed-subagent relationship to avoid noise when parent is waiting on its own child.
    if (currentSession && (
      currentSession.parentSessionId === otherJob.sessionId
      || otherSession.parentSessionId === currentSession.id
      || (otherJob.waitingForChildren instanceof Set && otherJob.waitingForChildren.has(currentSession.id))
    )) continue;
    const otherProject = normalizeDirPath(otherJob.project || otherSession.project);
    if (!otherProject || otherProject !== curProject) continue;
    const otherAgentMsg = Array.isArray(otherSession.messages)
      ? otherSession.messages.find((m) => m && m.id === otherJob.agentMsgId)
      : null;
    // A new lane title can include part of the first assignment. Its sibling
    // already receives the teammate's name, so don't echo that task here.
    if (splitRoundId && otherAgentMsg?.groupTurn?.roundId === splitRoundId) continue;
    const space = otherSession.spaceId && spaces ? spaces[otherSession.spaceId] : null;
    const memId = otherJob.memberId || (otherAgentMsg && otherAgentMsg.memberId) || otherSession.memberId || null;
    const mem = space && memId && Array.isArray(space.members)
      ? space.members.find((m) => m && m.id === memId) || null
      : null;
    const snap = otherAgentMsg && otherAgentMsg.memberSnapshot ? otherAgentMsg.memberSnapshot : null;
    const name = (snap && snap.name) || (mem && mem.name) || otherJob.engine || otherSession.engine || "智能体";
    const role = (snap && snap.role) || (mem && mem.role) || "";
    const who = role ? `${name}（${role}）` : name;
    const touchedFiles = extractMessageTouchedFiles(otherAgentMsg, null, 12);
    const items = (otherAgentMsg && otherAgentMsg.execution && Array.isArray(otherAgentMsg.execution.items))
      ? otherAgentMsg.execution.items
      : [];
    const activeItem = [...items].reverse().find((it) => it && (it.title || it.summary || it.command || it.type));
    const latestActivity = activeItem
      ? clipText(activeItem.title || activeItem.summary || activeItem.command || activeItem.type, 100)
      : "";
    const rawText = otherAgentMsg && typeof otherAgentMsg.text === "string" ? otherAgentMsg.text.trim() : "";
    const textTail = rawText ? clipText(rawText.slice(-220), 160) : "";
    peers.push({
      sessionId: otherSession.id,
      sessionTitle: clipText(otherSession.title || "进行中的对话", 60),
      who,
      engine: otherJob.engine || otherSession.engine || "",
      status: otherJob.stopRequested ? "正在停止" : "运行中",
      touchedFiles,
      latestActivity,
      textTail,
    });
    if (peers.length >= 6) break;
  }
  return peers;
}

function formatLivePeerLine(peer) {
  const parts = [`- ${peer.who}（${peer.status}）`];
  if (peer.sessionTitle) parts.push(`任务「${peer.sessionTitle}」`);
  if (peer.touchedFiles && peer.touchedFiles.length) parts.push(`当前已触及文件：${peer.touchedFiles.join("、")}`);
  if (peer.latestActivity) parts.push(`最近动作：${peer.latestActivity}`);
  if (peer.textTail) parts.push(`最新进展摘要：${peer.textTail}`);
  return parts.join("；");
}

function buildLiveDirectoryPrompt(livePeers) {
  if (!Array.isArray(livePeers) || !livePeers.length) return "";
  return [
    "【同目录实时动态｜其他智能体正在此目录工作】",
    "当前有其他成员/智能体正在同一工作目录中运行：",
    ...livePeers.map(formatLivePeerLine),
    "说明：以上为同目录实时状态同步，系统不限制你的操作方式——你可以自行决定如何配合：例如充当「监工」观察并复核对方进展与改动（查看 git status/diff、跑测试或给反馈）、新建独立 git 分支或 worktree 隔离开发、处理不重叠的文件，或视情况直接协作；只需留意对方可能正在写入的文件，以磁盘最新状态为准。",
  ].join("\n");
}

function groupRosterHash(space, currentMember, groupTurn) {
  if (!space || !currentMember || !Array.isArray(space.members) || space.members.length < 2) return null;
  if (groupTurn && groupTurn.directSingle === true) return null;
  if (space.mode !== "free" && !groupTurn) return null;
  const allowAutoMention = space.mode === "free" || Boolean(groupTurn && groupTurn.allowAutoMention);
  const sig = {
    spaceId: space.id || "",
    spaceName: space.name || "",
    mode: space.mode || "",
    allowAutoMention,
    selfId: currentMember.id || "",
    members: space.members.map((m) => [m.id, m.name, m.role || "", memberBriefSummary(m)]),
  };
  return crypto.createHash("sha256").update(JSON.stringify(sig)).digest("hex");
}

function isGroupPromptDelivered(session, member, hash) {
  if (!session || !member || !hash) return false;
  const rec = session.deliveredGroupPrompts && session.deliveredGroupPrompts[member.id];
  if (!rec || typeof rec !== "object") return false;
  const curNativeId = (session.nativeIds && session.nativeIds[member.engine]) || (session.engine === member.engine ? session.nativeId : null) || null;
  if (!curNativeId || rec.nativeId !== curNativeId) return false;
  if (rec.engine !== member.engine || rec.hash !== hash) return false;
  if ((rec.compactAt || null) !== (session.contextCompact?.createdAt || null)) return false;
  if ((rec.nativeCompactSeq || 0) !== (session.nativeCompactSeq || 0)) return false;
  return true;
}

function groupHistoryRow(message) {
  return message?.id && (message.role === "agent" || message.role === "user")
    && !["native_command", "group_turn", "group_notice", "handoff"].includes(message.kind);
}

function laneHistoryReceipt(messages, saved) {
  const through = typeof saved === "string" ? saved : saved?.throughId;
  return {
    through: through ? messages.findIndex(m => m?.id === through) : -1,
    pending: new Set(Array.isArray(saved?.pendingIds) ? saved.pendingIds : []),
    explicit: new Set(Array.isArray(saved) || saved instanceof Set ? saved : []),
  };
}

function advanceGroupLaneHistory(parent, memberId, processedIds) {
  const messages = parent.messages;
  const saved = parent.groupLaneDelivered?.[memberId] ?? parent.groupLaneCursors?.[memberId];
  const receipt = laneHistoryReceipt(messages, saved);
  const processed = receipt.explicit;
  for (const id of processedIds) processed.add(id);
  const through = Math.max(receipt.through, messages.findLastIndex(message => processed.has(message?.id)));
  if (through < 0) return;
  // A later task may finish while an older teammate reply is still streaming.
  // Rows intentionally aged out of the bounded recent-history window also advance
  // the cursor. In-flight replies stay pending and can be delivered when they finish.
  const pending = receipt.through < 0 ? new Set() : receipt.pending;
  for (const id of processed) pending.delete(id);
  for (let i = receipt.through + 1; i <= through; i++) {
    const message = messages[i];
    if (groupHistoryRow(message) && !processed.has(message.id)) pending.add(message.id);
  }
  parent.groupLaneDelivered ||= {};
  parent.groupLaneDelivered[memberId] = { throughId: messages[through].id, pendingIds: [...pending] };
}

function formatGroupHistoryForLane(parentSession, laneMemberId, deliveredIds, artifactsMap, maxChars = 24000, excludeMessageId = null) {
  const messages = (parentSession && Array.isArray(parentSession.messages)) ? parentSession.messages : [];
  if (!messages.length) return { text: "", deliveredIds: [], omittedIds: [], lastMessageId: null };
  const receipt = laneHistoryReceipt(messages, deliveredIds);
  const entries = [];
  const seenIds = [];
  let lastMessageId = null;
  const start = receipt.pending.size ? 0 : receipt.through + 1;
  for (let i = start; i < messages.length; i += 1) {
    const m = messages[i];
    if (!m || !m.id) continue;
    if (i <= receipt.through && !receipt.pending.has(m.id) || receipt.explicit.has(m.id)) continue;
    if (excludeMessageId && m.id === excludeMessageId) continue;
    if (!groupHistoryRow(m)) continue;
    if (m.role === "agent") {
      if (m.status === "streaming" || m.status === "stopping") continue;
      if (laneMemberId && m.memberId === laneMemberId) {
        seenIds.push(m.id);
        lastMessageId = m.id;
        continue;
      }
      const snap = m.memberSnapshot;
      const who = snap && snap.name
        ? (snap.role ? `${snap.name}（${snap.role}）` : snap.name)
        : (m.engine || "队友");
      const body = String(messageResultText(m) || "").trim();
      const edited = extractMessageTouchedFiles(m, artifactsMap, 12);
      const editLine = edited.length ? `\n（本条改动文件：${edited.join("、")}）` : "";
      if (body || editLine) entries.push({ id: m.id, text: `[${who}]\n${body || "(无正文)"}${editLine}` });
      else seenIds.push(m.id);
      lastMessageId = m.id;
    } else if (m.role === "user") {
      const body = String((typeof m.cleanText === "string" && m.cleanText.trim()) ? m.cleanText : (m.text || "")).trim();
      const recipient = m.steer && m.memberId && m.memberSnapshot?.name;
      if (body) entries.push({ id: m.id, text: `[${recipient ? "用户 → " + recipient : "用户"}]\n${body}` });
      else seenIds.push(m.id);
      lastMessageId = m.id;
    }
  }
  if (!entries.length) return { text: "", deliveredIds: seenIds, omittedIds: [], lastMessageId };
  // Keep the most recent blocks within maxChars budget.
  const kept = [];
  let total = 0;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const b = entries[i].text;
    if (kept.length && total + b.length + 2 > maxChars) break;
    kept.unshift(b.length > maxChars ? clipText(b, maxChars) : b);
    total += Math.min(b.length, maxChars) + 2;
  }
  const firstKept = entries.length - kept.length;
  return { text: kept.join("\n\n"), deliveredIds: seenIds.concat(entries.slice(firstKept).map(e => e.id)),
    omittedIds: entries.slice(0, firstKept).map(e => e.id), lastMessageId };
}

const HANDOFF_HINT = "仅在需要队友接力时，在公开回复中另起一行写「@成员名 请接手 具体任务」。把完整任务写在同一行，以句号结尾，随后空一行。群聊自动投递，无需额外工具。仅提及成员时不要使用指令格式。";

function handoffTrigger(groupTurn) {
  const from = groupTurn.fromMemberName;
  return `本次任务由 ${from} 交给你。需要对方继续处理时，另起一行写「@${from} 请接手 具体任务」。把完整任务写在同一行，以句号结尾，随后空一行。已完成且无需后续操作时，直接报告结果。`;
}

function buildGroupChatPrompt(space, currentMember, groupTurn, session, artifactsMap, livePeers = [], options = {}) {
  if (!space || !currentMember || !Array.isArray(space.members) || space.members.length < 2) return "";
  if (groupTurn?.directSingle) {
    const peers = space.members.filter(m => m.id !== currentMember.id).map(memberLabel).join("、");
    return [buildLiveDirectoryPrompt(livePeers), `可交接给${peers}。${HANDOFF_HINT}`].filter(Boolean).join("\n\n");
  }
  if (space.mode !== "free" && !groupTurn) return "";
  const roundId = groupTurn && groupTurn.roundId ? groupTurn.roundId : null;
  const teammateEdits = collectRoundTeammateEdits(session, roundId, artifactsMap);
  const parallelPeers = Array.isArray(options && options.parallelPeers) ? options.parallelPeers.filter(Boolean) : [];
  const hasParallelPeers = parallelPeers.length > 0;
  const peerNote = groupTurn?.split
    ? "用户已按成员分段，请只处理分给你的内容。同期收到其他分段的成员有" + parallelPeers.join("、") + "。"
    : "本轮与你同时收到本条消息、正在并行处理的队友：" + parallelPeers.join("、");
  const hasLivePeers = Array.isArray(livePeers) && livePeers.length > 0;
  const isFollowUpTrigger = Boolean(groupTurn && (groupTurn.kind === "handoff" || groupTurn.kind === "broadcast"));
  const swarm = options?.swarm === true;
  if (options && options.compact === true) {
    if (!teammateEdits.length && !hasLivePeers && !hasParallelPeers && !isFollowUpTrigger && !swarm) return "";
    const delta = [`【群聊续接｜${memberLabel(currentMember)}】`];
    if (hasParallelPeers) {
      delta.push(peerNote);
    }
    if (teammateEdits.length) {
      delta.push("本轮前面队友已改动的文件（以磁盘最新内容为准）：");
      for (const entry of teammateEdits) delta.push(`- ${entry.who}：${entry.files.join("、")}`);
    }
    if (hasLivePeers) {
      delta.push("当前同目录中还有其他正在运行的任务：");
      for (const peer of livePeers) delta.push(formatLivePeerLine(peer));
    }
    if (groupTurn && groupTurn.kind === "handoff" && groupTurn.fromMemberName) {
      delta.push(handoffTrigger(groupTurn));
    } else if (groupTurn && groupTurn.kind === "broadcast") {
      delta.push("触发：群聊并行回应中，请结合上下文自主回应或推进（可直接干活、开分支或实时监工）。");
    }
    if (swarm) delta.push(HANDOFF_HINT);
    return delta.join("\n");
  }
  const roster = space.members.map((m) => {
    const summary = memberBriefSummary(m);
    const selfTag = m.id === currentMember.id ? "（你）" : "";
    return `- @${m.name}${selfTag}${m.role ? ` · ${m.role}` : ""}${summary ? `：${summary}` : ""}`;
  });
  const lines = [
    `【团队群聊协作｜${space.name}】`,
    `你的身份：${memberLabel(currentMember)}`,
    "群内成员：",
    ...roster,
  ];
  if (hasParallelPeers) {
    lines.push(peerNote);
  }
  if (teammateEdits.length) {
    lines.push("本轮前面队友已改动的文件（供参考，以磁盘最新内容为准）：");
    for (const entry of teammateEdits) {
      lines.push(`- ${entry.who}：${entry.files.join("、")}`);
    }
  }
  if (hasLivePeers) {
    lines.push("当前同目录中还有其他正在运行的任务：");
    for (const peer of livePeers) lines.push(formatLivePeerLine(peer));
  }
  const allowAutoMention = space.mode === "free" || Boolean(groupTurn && groupTurn.allowAutoMention);
  lines.push(
    "协作说明（自主配合，不设死限制）：",
    "1. 你与队友共享同一条群聊记录，可以看到用户原话、队友回复与改动，以及同目录中正在并行工作的队友动态。",
    "2. 自主决定协作方式：系统不会硬性禁止你修改或执行——你可根据当前情况自由选择：直接动手开发/完善、在队友改动上衔接或修正、通过独立 git 分支 / worktree 隔离并行、分工处理不同文件，或担任「监工/审查」实时查看对方进展、核对 git diff、运行测试并指出问题与建议；留意同目录中已有或正在写入的文件即可。"
  );
  if (allowAutoMention || groupTurn?.kind === "broadcast" || swarm) lines.push("3. " + HANDOFF_HINT);
  if (groupTurn && groupTurn.kind === "handoff" && groupTurn.fromMemberName) {
    lines.push(handoffTrigger(groupTurn));
  } else if (groupTurn && groupTurn.kind === "broadcast") {
    lines.push("当前触发：本条消息已同时发给多位群成员并行处理，请结合你的职责与用户指令自主推进（可直接干活、开分支、分工或担任监工实时跟进）。");
  }
  return lines.join("\n");
}

// Structured @ addresses deliberately differ from the legacy string-ID broadcast.
// Old dispatchers reject them instead of broadcasting a split draft in full.
function addressedGroup(space, src) {
  const selected = src.groupDefaultMemberId;
  if (!["free", "mention"].includes(space?.mode) || !Array.isArray(space.members) || space.members.length < 2
      || (selected !== null && !space.members.some(m => m.id === selected)) || src.groupBroadcast
      || src.command || src.workflowId || src.resumedFrom || src.groupTurn || typeof src.text !== "string") {
    throw Object.assign(new Error("当前会话不支持这组点名，请重新选择成员"), { statusCode: 400 });
  }
  const plan = groupAddress.plan(space, src.text.trim(), selected);
  // Rebuild both the recipients and the text from the submitted draft. A rename,
  // deleted member or changed alias must never move a section to another lane.
  if (!plan || plan.error || !Array.isArray(src.groupMembers) || src.groupMembers.length !== plan.addresses.length
      || src.memberId !== plan.members[0].id || plan.addresses.some(({ id, engine, at }, i) => {
        const row = src.groupMembers[i];
        return row?.id !== id || row.engine !== engine || !Array.isArray(row.at) || row.at.length !== at.length || row.at.some((n, j) => n !== at[j]);
      })) {
    throw Object.assign(new Error(plan?.error || "点名或成员已变更，请确认消息分段后重新发送"), { statusCode: 409 });
  }
  const single = plan.members.length === 1;
  return {
    isGroup: true, targets: plan.members, defaultMemberId: selected, memberTexts: plan.memberTexts,
    split: plan.split, allowAutoMention: !single && space.mode === "free" && src.allowAutoMention !== false,
    ...(single ? { directSingle: true } : {}),
  };
}

function swarmMemberRequired() {
  return Object.assign(new Error("请为 /swarm 单独选择当前团队中的 Antigravity 成员"), { statusCode: 400, code: "SWARM_MEMBER_REQUIRED" });
}

function resolveGroupTargets(space, body) {
  const submitted = body?.[SPACE_SUBMISSION] || body || {};
  const swarmTask = parseSwarmTask(submitted.text);
  if (body?.groupDefaultMemberId !== undefined) {
    if (swarmTask !== null) throw swarmMemberRequired();
    return addressedGroup(space, { ...body, text: submitted.text, memberId: submitted.memberId });
  }
  if (!space || !Array.isArray(space.members)) {
    return { isGroup: false, targets: [], allowAutoMention: false };
  }
  const src = body && typeof body === "object" ? body : {};
  const byId = new Map(space.members.map((m) => [m.id, m]));
  if (swarmTask !== null) {
    const member = byId.get(submitted.memberId);
    if (member?.engine !== "antigravity" || (submitted.engine && submitted.engine !== member.engine) || src.groupBroadcast === true
      || (Array.isArray(src.groupMembers) && src.groupMembers.some(id => id !== member.id))) {
      throw swarmMemberRequired();
    }
    validateSwarmTask(swarmTask);
    return { isGroup: true, targets: [member], allowAutoMention: false };
  }
  if (!byId.size) return { isGroup: false, targets: [], allowAutoMention: false };
  if (Array.isArray(src.groupMembers) && src.groupMembers.length) {
    const targets = [];
    const seen = new Set();
    for (const rawId of src.groupMembers) {
      const id = typeof rawId === "string" ? rawId.trim() : "";
      const mem = byId.get(id);
      if (!mem) {
        const err = new Error("群聊目标成员不属于当前团队空间");
        err.statusCode = 400;
        throw err;
      }
      if (!seen.has(mem.id)) {
        seen.add(mem.id);
        targets.push(mem);
      }
    }
    return {
      isGroup: targets.length >= 2 || space.mode === "free" || (space.mode === "mention" && byId.size > 1),
      targets,
      allowAutoMention: src.allowAutoMention === true || (space.mode === "free" && src.allowAutoMention !== false),
      ...(targets.length === 1 && src.allowAutoMention === false ? { directSingle: true } : {}),
    };
  }
  if (space.mode === "free") {
    if (src.memberId && src.groupBroadcast !== true) {
      const mem = byId.get(src.memberId);
      if (!mem) {
        const err = new Error("该成员不属于这个团队空间");
        err.statusCode = 400;
        throw err;
      }
      const allowAutoMention = src.allowAutoMention !== false;
      return {
        isGroup: true,
        targets: [mem],
        allowAutoMention,
        ...(src.allowAutoMention === false ? { directSingle: true } : {}),
      };
    }
    return { isGroup: true, targets: space.members.slice(), allowAutoMention: true };
  }
  if (space.mode === "mention" && byId.size > 1 && src.groupBroadcast === true) {
    return { isGroup: true, targets: space.members.slice(), allowAutoMention: src.allowAutoMention === true };
  }
  if (space.mode === "mention" && byId.size > 1 && src.memberId) {
    const member = byId.get(src.memberId);
    if (!member) throw Object.assign(new Error("该成员不属于这个团队空间"), { statusCode: 400 });
    return { isGroup: true, targets: [member], allowAutoMention: src.allowAutoMention === true, directSingle: src.allowAutoMention !== true };
  }
  return { isGroup: false, targets: [], allowAutoMention: false };
}

function normalizeFreeMaxTurns(value, fallback = DEFAULT_FREE_MAX_TURNS) {
  if (value === undefined || value === null || value === "") return fallback;
  if (!Number.isSafeInteger(value) || value < MIN_FREE_MAX_TURNS || value > MAX_FREE_MAX_TURNS) {
    const err = new Error(`freeMaxTurns 必须是 ${MIN_FREE_MAX_TURNS} 到 ${MAX_FREE_MAX_TURNS} 的整数`);
    err.statusCode = 400;
    throw err;
  }
  return value;
}

// A legacy member can own the parent thread while its busy flag also reflects
// siblings. Only the physical job owns that member's execution slot.
function hasDirectSessionRun(session, job) {
  return Boolean(job || (session?.busy && !session.groupParentMemberId));
}

function newRoundId() {
  return `gr_${Date.now().toString(36)}_${crypto.randomBytes(4).toString("hex")}`;
}

module.exports = {
  SPACE_SUBMISSION,
  DEFAULT_FREE_MAX_TURNS,
  MIN_FREE_MAX_TURNS,
  MAX_FREE_MAX_TURNS,
  stripCodeForMentions,
  parseMemberMentions,
  explicitMemberHandoffs,
  antigravityPublicStage,
  antigravityHandoffFilter,
  collectRoundEditedFiles,
  collectRoundTeammateEdits,
  collectLiveDirectoryActivity,
  buildLiveDirectoryPrompt,
  groupRosterHash,
  isGroupPromptDelivered,
  formatGroupHistoryForLane,
  advanceGroupLaneHistory,
  buildGroupChatPrompt,
  resolveGroupTargets,
  normalizeFreeMaxTurns,
  hasDirectSessionRun,
  parseSwarmTask,
  validateSwarmTask,
  newRoundId,
};
