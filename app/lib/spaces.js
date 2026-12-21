"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { findTeam, memberSpaces } = require("./teams");
const { engineCapabilities } = require("./engine-capabilities");
const { getResourceProfiles } = require("./mh-resource-profiles");
const { DEFAULT_FREE_MAX_TURNS, normalizeFreeMaxTurns, SPACE_SUBMISSION } = require("./group-chat");

const SPACE_PREPARED = Symbol("spacePrepared");
const UNSAFE_IDS = new Set(["__proto__", "constructor", "prototype"]);
const own = (obj, key) => Object.prototype.hasOwnProperty.call(obj || {}, key);
const object = value => Boolean(value && typeof value === "object" && !Array.isArray(value));
const clone = value => JSON.parse(JSON.stringify(value));
function fail(message, statusCode = 400) { return Object.assign(new Error(message), { statusCode }); }
function assertBody(body) { if (!object(body)) throw fail("请求体必须是对象"); }
function text(value, field, max, required = false) {
  if (value == null && !required) return "";
  if (typeof value !== "string") throw fail(`${field} 必须是字符串`);
  const out = value.trim();
  if ((required && !out) || [...out].length > max) throw fail(`${field} 必须为${required ? " 1 到" : "不超过"} ${max} 个字符`);
  return out;
}
function nullableText(value, field, max) { return value == null || value === "" ? null : text(value, field, max, true); }
function color(value, field, fallback = "#5e5ce6") {
  if (value === undefined) return fallback;
  if (typeof value !== "string" || !/^#[0-9a-f]{6}$/i.test(value)) throw fail(`${field} 必须是 #rrggbb 颜色`);
  return value.toLowerCase();
}
function pathKey(value) { const normalized = path.resolve(value); return process.platform === "win32" ? normalized.toLowerCase() : normalized; }
function samePath(a, b) { return pathKey(a) === pathKey(b); }
function insidePath(child, parent) { const rel = path.relative(pathKey(parent), pathKey(child)); return rel === "" || (!path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${path.sep}`)); }
function absoluteFolder(value, field, migration) {
  if (typeof value !== "string" || !path.isAbsolute(value) || value.includes("\0")) throw fail(`${field} 必须是绝对路径`);
  const folder = path.resolve(value);
  if (!migration) {
    let valid = false;
    try { valid = fs.statSync(folder).isDirectory(); } catch (_) { /* Missing or inaccessible is invalid input. */ }
    if (!valid) throw fail(`${field} 不是已存在的目录`);
  }
  return folder;
}
function assertEngine(relay, engine, field, { executionMode = null, allowFullOnly = false } = {}) {
  if (typeof engine !== "string" || !own(relay.store.state.connections, engine) || (typeof relay._engineAllowed === "function" && !relay._engineAllowed(engine))) throw fail(`${field} 是未知的引擎`);
  const connection = relay.store.state.connections[engine];
  const caps = typeof relay.engineCapabilities === "function" ? relay.engineCapabilities(engine) : engineCapabilities(connection.protocol, null, engine);
  if (["native_policy", "controlled_tools"].includes(caps && caps.restrictionGuarantee)) return;
  const supportsFull = Array.isArray(caps && caps.executionModes) && caps.executionModes.includes("full");
  if (supportsFull && (executionMode === "full" || allowFullOnly)) return;
  if (supportsFull) throw fail(`${field}：该引擎当前仅支持「完全访问」模式，在团队空间中请将其权限设为「完全访问」`);
  throw fail(`${field}：该引擎没有执行限制保障，不能用于团队空间`);
}
function modelBinding(relay, raw, field, migration, engineOpts) {
  if (!object(raw)) throw fail(`${field} 必须是对象`);
  const engine = text(raw.engine, `${field}.engine`, 128, true);
  if (!migration) assertEngine(relay, engine, `${field}.engine`, engineOpts);
  const model = nullableText(raw.model, `${field}.model`, 120);
  const id = nullableText(raw.sourceConnectionId, `${field}.sourceConnectionId`, 128);
  const revision = raw.sourceConnectionRevision == null ? null : raw.sourceConnectionRevision;
  if (revision !== null && (!Number.isSafeInteger(revision) || revision < 1)) throw fail(`${field}.sourceConnectionRevision 必须是正整数`);
  if (engine === "pi") {
    if (!id || !revision || !model) throw fail(`${field}：Pi 必须指定模型来源和版本，以及非空模型`);
    if (!migration) {
      const source = relay.modelSources && typeof relay.modelSources.get === "function" ? relay.modelSources.get(id) : null;
      if (!source) throw fail(`${field}.sourceConnectionId 模型来源不存在`);
      if (source.revision !== revision) throw fail(`${field}.sourceConnectionRevision 模型来源版本已变化`);
    }
  } else if (id || revision !== null) throw fail(`${field}：非 Pi 引擎不能指定模型来源`);
  return { engine, model, sourceConnectionId: id, sourceConnectionRevision: revision };
}
function modelAllowed(space, input) {
  if (!space.allowedModels.length) return true;
  return space.allowedModels.some(item => item.engine === input.engine
    && (!input.model || item.model === input.model)
    && (input.engine !== "pi" || (item.sourceConnectionId === input.sourceConnectionId && item.sourceConnectionRevision === input.sourceConnectionRevision)));
}
function normalizeSpace(relay, raw, existing, migration = false) {
  assertBody(raw);
  const name = text(raw.name, "name", 24, true);
  const foldersRaw = raw.folders;
  if (!Array.isArray(foldersRaw) || foldersRaw.length < 1 || foldersRaw.length > 16) throw fail("folders 必须包含 1 到 16 个文件夹");
  const folders = [];
  foldersRaw.forEach((item, i) => { const folder = absoluteFolder(item, `folders[${i}]`, migration); if (!folders.some(prior => samePath(prior, folder))) folders.push(folder); });
  const primaryFolder = raw.primaryFolder == null ? folders[0] : absoluteFolder(raw.primaryFolder, "primaryFolder", migration);
  if (!folders.some(folder => samePath(folder, primaryFolder))) throw fail("primaryFolder 必须在 folders 中");
  const allowedRaw = raw.allowedModels === undefined ? [] : raw.allowedModels;
  if (!Array.isArray(allowedRaw) || allowedRaw.length > 64) throw fail("allowedModels 必须是最多 64 条的数组");
  const allowedModels = [];
  for (const [i, item] of allowedRaw.entries()) {
    const binding = modelBinding(relay, item, `allowedModels[${i}]`, migration, { allowFullOnly: true });
    if (!allowedModels.some(prior => JSON.stringify(prior) === JSON.stringify(binding))) allowedModels.push(binding);
  }
  const mode = raw.mode === undefined ? "relay" : raw.mode;
  if (!["lead", "relay", "mention", "free"].includes(mode)) throw fail("mode 必须是 lead、relay、mention 或 free");
  const freeMaxTurns = normalizeFreeMaxTurns(raw.freeMaxTurns, existing && Number.isSafeInteger(existing.freeMaxTurns) ? existing.freeMaxTurns : DEFAULT_FREE_MAX_TURNS);
  const membersRaw = raw.members === undefined ? [] : raw.members;
  if (!Array.isArray(membersRaw) || membersRaw.length > 12) throw fail("members 必须是最多 12 个成员的数组");
  const used = new Set();
  const members = membersRaw.map((member, i) => {
    const field = `members[${i}]`;
    if (!object(member)) throw fail(`${field} 必须是对象`);
    let id = member.id;
    if (typeof id !== "string" || !/^m_[a-z0-9]{6,24}$/.test(id) || used.has(id)) {
      if (migration) throw fail(`${field}.id 不合法或重复`);
      do { id = `m_${crypto.randomBytes(8).toString("hex")}`; } while (used.has(id));
    }
    used.add(id);
    const executionMode = member.executionMode === undefined ? "read-only" : member.executionMode;
    if (!["read-only", "project", "full"].includes(executionMode)) throw fail(`${field}.executionMode 必须是 read-only、project 或 full`);
    const binding = modelBinding(relay, member, field, migration, { executionMode });
    if (member.botId != null) throw fail(`${field}.botId：Bot 档案尚未上线（需要后端任务十二）`);
    if (!modelAllowed({ allowedModels }, binding)) throw fail(`${field}.model：该模型不在团队空间允许的范围内`);
    const shape = member.shape === undefined ? "circle" : member.shape;
    if (!["circle", "squircle", "pill", "diamond"].includes(shape)) throw fail(`${field}.shape 不合法`);
    let resourceRole;
    if (member.resourceRole != null) {
      const ref = member.resourceRole;
      if (!object(ref) || !["user", "project"].includes(ref.scope)) throw fail(`${field}.resourceRole 无效`);
      resourceRole = { scope: ref.scope, name: text(ref.name, "角色文件名", 128, true),
        projectId: ref.scope === "project" ? text(ref.projectId, "角色所属项目", 200, true) : null,
        revision: text(ref.revision, "角色文件版本", 128, true) };
    }
    return { id, name: text(member.name, `${field}.name`, 24, true), role: text(member.role, `${field}.role`, 24), ...binding,
      ...(resourceRole ? { resourceRole } : {}),
      effort: nullableText(member.effort, `${field}.effort`, 24), executionMode,
      brief: text(member.brief, `${field}.brief`, 4000), botId: null, color: color(member.color, `${field}.color`), shape };
  });
  const leadMemberId = nullableText(raw.leadMemberId, "leadMemberId", 48);
  if ((mode === "lead" && !leadMemberId) || (leadMemberId && !members.some(member => member.id === leadMemberId))) throw fail("leadMemberId 必须指向本空间成员，lead 模式下不能为空");
  const relayTeamId = nullableText(raw.relayTeamId, "relayTeamId", 48);
  if (!migration && relayTeamId && !findTeam(relay.store.state.settings, relayTeamId)) throw fail("relayTeamId 引用的团队模板不存在");
  const order = raw.order === undefined ? (existing ? existing.order : 0) : raw.order;
  if (!Number.isSafeInteger(order)) throw fail("order 必须是整数");
  return { name, color: color(raw.color, "color"), folders, primaryFolder, allowedModels, mode, freeMaxTurns, members, leadMemberId, relayTeamId, order };
}
function migrateSpaces(raw) {
  const spaces = {};
  if (!object(raw)) return spaces;
  for (const [id, value] of Object.entries(raw)) {
    if (!/^sp_[a-zA-Z0-9_-]{1,100}$/.test(id) || UNSAFE_IDS.has(id) || !object(value) || value.id !== id) continue;
    try {
      if (!Number.isSafeInteger(value.revision) || value.revision < 1 || !Number.isFinite(Date.parse(value.createdAt)) || !Number.isFinite(Date.parse(value.updatedAt))) continue;
      spaces[id] = { id, ...normalizeSpace(null, value, null, true), createdAt: value.createdAt, updatedAt: value.updatedAt, revision: value.revision };
    } catch (_) { /* A malformed space is isolated; other state remains loadable. */ }
  }
  return spaces;
}
function spaceOf(relay, id) { const spaces = relay.store.state.spaces || {}; return typeof id === "string" && own(spaces, id) ? spaces[id] : null; }
function assertProject(space, project) {
  if (typeof project !== "string" || !path.isAbsolute(project) || !space.folders.some(folder => insidePath(project, folder))) throw fail("该文件夹不在团队空间的工作范围内");
  // Resolve aliases as well as lexical paths: a symlink inside an allowed root must not escape it.
  try {
    if (!fs.statSync(project).isDirectory()) throw fail("该文件夹不在团队空间的工作范围内");
    const actual = fs.realpathSync(project);
    const roots = space.folders.map(folder => { try { return fs.realpathSync(folder); } catch (_) { return folder; } });
    if (!roots.some(folder => insidePath(actual, folder))) throw fail("该文件夹不在团队空间的工作范围内");
  } catch (error) {
    if (error.statusCode) throw error;
    throw fail("该文件夹不在团队空间的工作范围内");
  }
}
function assertMode(mode) {
  if (mode != null && !["read-only", "project", "full"].includes(mode)) throw fail("团队空间的 executionMode 必须是 read-only、project 或 full");
}
function resolveSessionSpace(relay, current, input) {
  const src = input || {};
  const spaceId = own(src, "spaceId") ? src.spaceId : current && current.spaceId || null;
  let memberId = own(src, "memberId") ? src.memberId : current && current.memberId || null;
  if (spaceId == null) {
    if (own(src, "spaceId") && src.spaceId === null) memberId = null;
    if (memberId != null) throw fail("只给 memberId 时必须指定 spaceId");
    return { spaceId: null, memberId: null, project: own(src, "project") ? src.project : current && current.project };
  }
  const space = spaceOf(relay, spaceId);
  if (!space) throw fail("团队空间不存在");
  if (current && current.spaceId !== spaceId && !own(src, "memberId")) memberId = null;
  if (memberId != null && !space.members.some(member => member.id === memberId)) throw fail("该成员不属于这个团队空间");
  const project = own(src, "project") && src.project != null && src.project !== "" ? src.project : current && current.project || space.primaryFolder;
  assertProject(space, project);
  const engine = src.engine || current && current.engine || relay.store.state.settings.defaultEngine || "codex";
  const mode = own(src, "executionMode") ? src.executionMode : current && current.executionMode || relay.store.state.settings.executionMode;
  assertEngine(relay, engine, "engine", { executionMode: mode });
  assertMode(mode);
  return { spaceId, memberId: memberId || null, project: path.resolve(project) };
}
function currentNativeIdFor(session, engine) {
  if (!session || !engine) return null;
  return (session.nativeIds && session.nativeIds[engine]) || (session.engine === engine ? session.nativeId : null) || null;
}
function briefHashOf(brief) {
  return crypto.createHash("sha256").update(String(brief || "")).digest("hex");
}
function memberBriefDelivered(session, member, briefHash) {
  if (!session || !member || !briefHash) return false;
  const rec = session.deliveredMemberBriefs && session.deliveredMemberBriefs[member.id];
  if (!rec || typeof rec !== "object") return false;
  const curNativeId = currentNativeIdFor(session, member.engine);
  if (!curNativeId || rec.nativeId !== curNativeId) return false;
  if (rec.engine !== member.engine || rec.hash !== briefHash) return false;
  if ((rec.compactAt || null) !== (session.contextCompact?.createdAt || null)) return false;
  if ((rec.nativeCompactSeq || 0) !== (session.nativeCompactSeq || 0)) return false;
  return true;
}
function submittedSpaceText(src) {
  return src?.[SPACE_SUBMISSION] ? src[SPACE_SUBMISSION].text : src?.text;
}
function normalizeMemberModelEntry(engine, raw) {
  if (!object(raw)) return null;
  const out = {};
  if (own(raw, "model")) out.model = typeof raw.model === "string" && raw.model.trim() ? raw.model.trim() : null;
  if (own(raw, "effort")) out.effort = typeof raw.effort === "string" && raw.effort.trim() ? raw.effort.trim() : null;
  if (engine === "pi") {
    if (own(raw, "sourceConnectionId")) out.sourceConnectionId = typeof raw.sourceConnectionId === "string" && raw.sourceConnectionId.trim() ? raw.sourceConnectionId.trim() : null;
    if (own(raw, "sourceConnectionRevision")) out.sourceConnectionRevision = Number.isSafeInteger(raw.sourceConnectionRevision) && raw.sourceConnectionRevision >= 1 ? raw.sourceConnectionRevision : null;
  }
  return Object.keys(out).length ? out : null;
}
function resolveSessionMemberModel(relay, session, member, explicitBody, options) {
  const base = {
    model: member.model ?? null,
    effort: member.effort ?? null,
    sourceConnectionId: member.engine === "pi" ? (member.sourceConnectionId ?? null) : null,
    sourceConnectionRevision: member.engine === "pi" ? (member.sourceConnectionRevision ?? null) : null,
  };
  const workflow = Boolean(options && options.workflow);
  const sessions = relay?.store?.state?.sessions || {};
  const parent = session?.groupLane?.parentSessionId && own(sessions, session.groupLane.parentSessionId)
    ? sessions[session.groupLane.parentSessionId]
    : null;
  const owner = parent || session || null;
  const saved = !workflow && owner?.memberModels && object(owner.memberModels) && own(owner.memberModels, member.id)
    ? normalizeMemberModelEntry(member.engine, owner.memberModels[member.id])
    : null;
  const lane = parent
    ? session
    : (owner?.groupLanes && typeof owner.groupLanes[member.id] === "string" && own(sessions, owner.groupLanes[member.id])
      ? sessions[owner.groupLanes[member.id]]
      : null);

  let pinned = null;
  if (saved) {
    const model = own(saved, "model") ? saved.model : base.model;
    const effort = own(saved, "effort") ? saved.effort : (model === base.model ? base.effort : null);
    pinned = {
      model,
      effort,
      sourceConnectionId: member.engine === "pi" ? (own(saved, "sourceConnectionId") ? saved.sourceConnectionId : base.sourceConnectionId) : null,
      sourceConnectionRevision: member.engine === "pi" ? (own(saved, "sourceConnectionRevision") ? saved.sourceConnectionRevision : base.sourceConnectionRevision) : null,
    };
  } else if (!workflow && lane && lane.engine === member.engine) {
    const lanePrefs = lane.enginePrefs && object(lane.enginePrefs) ? lane.enginePrefs[member.engine] : null;
    const hasLanePinned = Boolean(
      (lanePrefs && own(lanePrefs, "model"))
      || (Array.isArray(lane.messages) && lane.messages.length > 0)
      || lane.nativeId
      || lane.nativeIds?.[member.engine]
    );
    if (hasLanePinned) {
      const model = lanePrefs && own(lanePrefs, "model") ? (lanePrefs.model || null) : (lane.model || null);
      const effort = lanePrefs && own(lanePrefs, "effort") ? (lanePrefs.effort || null) : (lane.effort || null);
      pinned = {
        model,
        effort,
        sourceConnectionId: member.engine === "pi" ? (lane.piBinding?.sourceConnectionId ?? lane.sourceConnectionId ?? base.sourceConnectionId) : null,
        sourceConnectionRevision: member.engine === "pi" ? (lane.piBinding?.sourceConnectionRevision ?? lane.sourceConnectionRevision ?? base.sourceConnectionRevision) : null,
      };
    }
  } else if (!workflow && !lane && owner && owner.engine === member.engine && (owner.memberId === member.id || owner.groupParentMemberId === member.id)) {
    const ownPrefs = owner.enginePrefs && object(owner.enginePrefs) ? owner.enginePrefs[member.engine] : null;
    const hasOwnPinned = Boolean(
      (ownPrefs && own(ownPrefs, "model"))
      || (Array.isArray(owner.messages) && owner.messages.length > 0)
      || owner.nativeId
      || owner.nativeIds?.[member.engine]
    );
    if (hasOwnPinned) {
      const model = ownPrefs && own(ownPrefs, "model") ? (ownPrefs.model || null) : (owner.model || null);
      const effort = ownPrefs && own(ownPrefs, "effort") ? (ownPrefs.effort || null) : (owner.effort || null);
      pinned = {
        model,
        effort,
        sourceConnectionId: member.engine === "pi" ? (owner.piBinding?.sourceConnectionId ?? owner.sourceConnectionId ?? base.sourceConnectionId) : null,
        sourceConnectionRevision: member.engine === "pi" ? (owner.piBinding?.sourceConnectionRevision ?? owner.sourceConnectionRevision ?? base.sourceConnectionRevision) : null,
      };
    }
  }

  const current = pinned || base;
  const explicitMemberMatch = Boolean(
    !workflow
    && object(explicitBody)
    && own(explicitBody, "memberId")
    && explicitBody.memberId === member.id
    && (!own(explicitBody, "engine") || explicitBody.engine === member.engine)
    && (own(explicitBody, "model") || own(explicitBody, "effort") || (member.engine === "pi" && own(explicitBody, "sourceConnectionId")))
  );
  if (!explicitMemberMatch) return current;
  const model = own(explicitBody, "model")
    ? (typeof explicitBody.model === "string" && explicitBody.model.trim() ? explicitBody.model.trim() : null)
    : current.model;
  const effort = own(explicitBody, "effort")
    ? (typeof explicitBody.effort === "string" && explicitBody.effort.trim() ? explicitBody.effort.trim() : null)
    : (model !== current.model ? null : current.effort);
  const sourceConnectionId = member.engine === "pi"
    ? (own(explicitBody, "sourceConnectionId") ? (explicitBody.sourceConnectionId || null) : current.sourceConnectionId)
    : null;
  const sourceConnectionRevision = member.engine === "pi"
    ? (own(explicitBody, "sourceConnectionRevision") ? (explicitBody.sourceConnectionRevision ?? null) : (sourceConnectionId === current.sourceConnectionId ? current.sourceConnectionRevision : null))
    : null;
  return { model, effort, sourceConnectionId, sourceConnectionRevision };
}
function pinSessionMemberModel(relay, session, memberId, resolved, engine) {
  if (!session || !memberId || !resolved) return;
  const sessions = relay?.store?.state?.sessions || {};
  const owner = session.groupLane?.parentSessionId && own(sessions, session.groupLane.parentSessionId)
    ? sessions[session.groupLane.parentSessionId]
    : session;
  if (!owner || !owner.spaceId) return;
  const entry = {
    model: resolved.model ?? null,
    effort: resolved.effort ?? null,
    ...(engine === "pi" ? {
      sourceConnectionId: resolved.sourceConnectionId ?? null,
      sourceConnectionRevision: resolved.sourceConnectionRevision ?? null,
    } : {}),
  };
  if (!object(owner.memberModels)) owner.memberModels = {};
  owner.memberModels[memberId] = entry;
}
function prepareSpaceInput(relay, session, body, options) {
  const src = object(body) ? { ...body } : {};
  if (body && body[SPACE_PREPARED]) return src;
  delete src.spaceBrief;
  if (options?.workflow && src.memberSpaceId && (!src.memberId || src.memberSpaceId !== session.spaceId)) {
    throw fail("成员绑定属于其他团队空间，请在原空间运行或重新选择成员");
  }
  if (!session.spaceId) {
    if (src.memberId != null) throw fail("只给 memberId 时必须指定 spaceId");
    return src;
  }
  const space = spaceOf(relay, session.spaceId);
  if (!space) throw fail("团队空间不存在");
  const workflow = options && options.workflow;
  if (workflow && src.memberId && !src.memberSpaceId && memberSpaces(relay.store.state.spaces, src.memberId).length > 1) {
    throw fail("多个空间有相同成员标识，请重新选择以确认所属空间");
  }
  let memberId = own(src, "memberId") ? src.memberId : workflow ? null : session.memberId || null;
  src[SPACE_SUBMISSION] = Object.freeze({ text: src.text, memberId, engine: src.engine });
  if (!workflow && Array.isArray(src.groupMembers) && src.groupMembers.length && (!own(src, "memberId") || !src.memberId)) {
    memberId = src.groupMembers[0];
  } else if (!workflow && space.mode === "free" && src.groupBroadcast === true && space.members.length && (!own(src, "memberId") || !src.memberId)) {
    memberId = space.members[0].id;
  }
  if (!memberId && !workflow && space.mode === "lead") memberId = space.leadMemberId;
  if (!memberId && !workflow && space.mode === "free" && space.members.length) memberId = space.members[0].id;
  const member = memberId == null ? null : space.members.find(item => item.id === memberId);
  if (memberId != null && !member) throw fail("该成员不属于这个团队空间");
  src.memberId = memberId || null;
  if (member) {
    src.memberSnapshot = {
      memberId: member.id,
      name: member.name,
      role: member.role || "",
      color: member.color,
      shape: member.shape,
      engine: member.engine,
    };
    const resolved = resolveSessionMemberModel(relay, session, member, src, options);
    src.engine = member.engine;
    src.executionMode = member.executionMode;
    src.model = resolved.model;
    src.effort = resolved.effort;
    src.sourceConnectionId = resolved.sourceConnectionId;
    src.sourceConnectionRevision = resolved.sourceConnectionRevision;
    // Member selection is authoritative; do not carry an account from the previous engine.
    src.accountConnectionId = member.engine === "pi" ? null : "local-native";
    let brief = member.brief;
    if (member.resourceRole) {
      const profile = getResourceProfiles(relay, { ...member.resourceRole, kind: "agents", project: session.project });
      if (profile.revision !== member.resourceRole.revision) throw fail("成员的角色文件已变化，请在团队设置里重新选择此角色", 409);
      brief = [profile.brief, brief].filter(Boolean).join("\n\n");
    }
    if (brief) {
      const briefHash = briefHashOf(brief);
      const alreadyDelivered = !workflow && memberBriefDelivered(session, member, briefHash);
      if (!alreadyDelivered) {
        src.memberBriefHash = briefHash;
        if (src.command || member.engine === "antigravity") src.spaceBrief = brief;
        else {
          const rawText = String(src.text || "");
          const prefix = `${brief}\n\n`;
          src.text = rawText.startsWith(prefix) ? rawText : `${prefix}${rawText}`;
        }
      }
    }
  }
  src[SPACE_PREPARED] = true;
  return src;
}
function stripSpaceBrief(relay, session, rawText, memberId) {
  let out = String(rawText || "");
  if (!out || !session || !session.spaceId) return out;
  const space = spaceOf(relay, session.spaceId);
  if (!space || !Array.isArray(space.members) || !space.members.length) return out;
  const targetId = memberId || session.memberId || (space.mode === "lead" ? space.leadMemberId : null);
  const ordered = targetId
    ? [...space.members.filter(m => m && m.id === targetId), ...space.members.filter(m => m && m.id !== targetId)]
    : space.members;
  const prefixes = [];
  for (const member of ordered) {
    if (!member) continue;
    const baseBrief = String(member.brief || "").trim();
    if (member.resourceRole) {
      try {
        const profile = getResourceProfiles(relay, { ...member.resourceRole, kind: "agents", project: session.project });
        const combined = [profile && profile.brief, baseBrief].filter(Boolean).join("\n\n").trim();
        if (combined) prefixes.push(`${combined}\n\n`);
      } catch (_) { /* Keep fallback to plain member.brief if role profile is unavailable. */ }
    }
    if (baseBrief) prefixes.push(`${baseBrief}\n\n`);
  }
  let changed = true;
  while (changed && out) {
    changed = false;
    for (const prefix of prefixes) {
      if (out.startsWith(prefix)) {
        out = out.slice(prefix.length);
        changed = true;
        break;
      }
    }
  }
  return out;
}
function validateTeamModelChoice(relay, session, input) {
  if (!input?.model || (relay._protocol?.(input.engine) || input.engine) !== "codex") return;
  const models = relay.modelsCache?.currentCodexTeamModels?.(input.engine, session.project);
  if (models && !models.some(row => row.id === input.model || row.model === input.model)) {
    throw Object.assign(fail(`当前 Codex 模型目录未列出 ${input.model}。请刷新模型列表，修改团队成员或步骤的模型后重新发送。`, 409), { code: "TEAM_MODEL_NOT_LISTED" });
  }
}
function validateSpaceExecution(relay, session, input, { startingTurn = false, workflow = false } = {}) {
  if (!session.spaceId) {
    if (input.memberId != null) throw fail("只给 memberId 时必须指定 spaceId");
    if (startingTurn && (workflow || session.workflowId)) validateTeamModelChoice(relay, session, input);
    return input;
  }
  const space = spaceOf(relay, session.spaceId);
  if (!space) throw fail("团队空间不存在");
  if (input.memberId != null && !space.members.some(member => member.id === input.memberId)) throw fail("该成员不属于这个团队空间");
  // afterTurn snapshots only session.project. Enforcement therefore requires all three:
  // an allowed cwd, read-only/project mode, and native_policy/controlled_tools engine guarantees.
  // Snapshotting cannot discover writes outside cwd; the engine policy owns that boundary.
  assertProject(space, session.project);
  assertEngine(relay, input.engine, "engine", { executionMode: input.executionMode });
  assertMode(input.executionMode);
  if (!modelAllowed(space, input)) throw fail("该模型不在团队空间允许的范围内");
  if (startingTurn) validateTeamModelChoice(relay, session, input);
  if (!input.model) input.modelSource = "engine-default";
  return input;
}
function attachSpaceServices(relay) {
  const state = relay.store.state;
  if (!object(state.spaces)) state.spaces = {};
  const stamp = () => new Date(typeof relay.now === "function" ? relay.now() : Date.now()).toISOString();
  const persist = () => relay.store.save();
  const list = () => Object.values(state.spaces).sort((a, b) => a.order - b.order || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  relay.listSpaces = () => ({ spaces: clone(list()) });
  relay.createSpace = body => {
    assertBody(body);
    for (const key of ["id", "createdAt", "updatedAt", "revision", "expectedRevision"]) if (own(body, key)) throw fail(`${key} 不允许新建时指定`);
    const normalized = normalizeSpace(relay, body, null);
    normalized.order = Math.max(-1, ...Object.values(state.spaces).map(space => space.order)) + 1;
    const id = `sp_${Date.now().toString(36)}_${crypto.randomBytes(4).toString("hex")}`;
    const createdAt = stamp();
    const space = { id, ...normalized, createdAt, updatedAt: createdAt, revision: 1 };
    state.spaces[id] = space;
    persist();
    return { space: clone(space) };
  };
  relay.patchSpace = (id, body) => {
    assertBody(body);
    const previous = spaceOf(relay, id);
    if (!previous) throw fail("团队空间不存在", 404);
    if (own(body, "expectedRevision") && body.expectedRevision !== previous.revision) throw fail("space_revision_changed", 409);
    for (const key of ["id", "createdAt", "updatedAt", "revision"]) if (own(body, key)) throw fail(`${key} 不允许修改`);
    const space = { ...previous, ...normalizeSpace(relay, { ...previous, ...body }, previous), updatedAt: stamp(), revision: previous.revision + 1 };
    state.spaces[id] = space;
    // A refresh after a failed or delayed PATCH must see the committed revision.
    try { persist(); }
    catch (error) { state.spaces[id] = previous; throw error; }
    return { space: clone(space) };
  };
  relay.deleteSpace = id => {
    if (!spaceOf(relay, id)) throw fail("团队空间不存在", 404);
    let detachedSessions = 0;
    const detached = [];
    for (const session of Object.values(state.sessions)) {
      if (!session || session.spaceId !== id) continue;
      session.spaceId = null; session.memberId = null;
      delete session.groupParentMemberId;
      delete session.memberModels;
      if (typeof relay.store.touchSession === "function") relay.store.touchSession(session);
      detached.push(session);
      detachedSessions += 1;
    }
    delete state.spaces[id];
    persist();
    if (typeof relay.emitSession === "function") detached.forEach(session => relay.emitSession(session));
    return { ok: true, detachedSessions };
  };
  relay.reorderSpaces = body => {
    assertBody(body);
    const ids = body.ids;
    const currentIds = Object.keys(state.spaces);
    if (!Array.isArray(ids) || ids.length !== currentIds.length || new Set(ids).size !== ids.length || ids.some(id => typeof id !== "string" || !own(state.spaces, id))) throw fail("ids 必须恰好是现有全部空间 id 的排列");
    ids.forEach((id, order) => { const space = state.spaces[id]; if (space.order !== order) { space.order = order; space.revision += 1; space.updatedAt = stamp(); } });
    persist();
    return relay.listSpaces();
  };
}

module.exports = { SPACE_PREPARED, attachSpaceServices, migrateSpaces, resolveSessionSpace, prepareSpaceInput, resolveSessionMemberModel, pinSessionMemberModel, submittedSpaceText, stripSpaceBrief, validateSpaceExecution, modelAllowed, briefHashOf, memberBriefDelivered };
