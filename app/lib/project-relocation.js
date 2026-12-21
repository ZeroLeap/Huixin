"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { canonical } = require("./project-menu");
const { normalizeProject, newId } = require("./store");
const { resolveSessionSpace } = require("./spaces");
const { steerBlocked } = require("./queue-selection");

const fail = (statusCode, message, code) => Object.assign(new Error(message), { statusCode, code });
const changed = () => fail(409, "项目目录或对话状态已变化，请刷新后重试");
const same = (a, b) => canonical(a) !== null && canonical(a) === canonical(b);

function localDirectory(value) {
  if (typeof value !== "string" || !path.isAbsolute(value) || value.length > 32767 ||
      /[\x00-\x1f]/.test(value) || /^[\\/]{2}/.test(value)) return null;
  if (process.platform === "win32" && (!/^[a-z]:[\\/]/i.test(value) || /[:*?"<>|]/.test(value.slice(2)))) return null;
  const resolved = path.resolve(value);
  return resolved === path.parse(resolved).root ? null : resolved;
}

// Names and contents are not proof of identity. Birth time also guards against
// recycled inode numbers. No marker files or repository metadata are needed.
function identity(stat) {
  if (!stat.isDirectory() || stat.isSymbolicLink() || !stat.ino || !stat.dev || stat.birthtimeNs <= 0n) return null;
  return crypto.createHash("sha256").update([stat.dev, stat.ino, stat.birthtimeNs].join(":")).digest("hex");
}

function inspect(directory) {
  if (!directory) return { status: "unsafe" };
  const root = path.parse(directory).root;
  let current = root, stat;
  try {
    for (const part of directory.slice(root.length).split(path.sep)) {
      current = path.join(current, part);
      stat = fs.lstatSync(current, { bigint: true });
      if (stat.isSymbolicLink()) return { status: "unsafe" };
      if (!stat.isDirectory()) return { status: "unavailable" };
    }
    if (!same(fs.realpathSync.native(directory), directory)) return { status: "unsafe" };
    return { status: "ready", identity: identity(stat) };
  } catch (error) {
    return { status: error.code === "ENOENT" ? "missing" : "unavailable" };
  }
}

// Never follow a link or perform an unbounded/recursive directory search.
async function findRenamed(directory, expected) {
  const parent = localDirectory(path.dirname(directory));
  if (!expected || !parent || inspect(parent).status !== "ready") return null;
  let match = null, seen = 0;
  try {
    for await (const entry of await fs.promises.opendir(parent)) {
      if (++seen > 512) return null;
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const candidate = path.join(parent, entry.name);
      const stat = await fs.promises.lstat(candidate, { bigint: true });
      if (identity(stat) !== expected) continue;
      if (match) return null;
      match = candidate;
    }
  } catch (error) {
    if (!["ENOENT", "ENOTDIR", "EPERM", "EACCES"].includes(error.code)) throw error;
    return null;
  }
  return match;
}

function attachProjectRelocation(relay, handoff) {
  const { state } = relay.store;
  function projectsAt(directory) {
    const key = canonical(directory);
    return Object.values(state.projects).filter(p => canonical(p.path) === key);
  }
  function sessionsAt(directory) {
    const key = canonical(directory);
    return Object.values(state.sessions).filter(s => canonical(s.project) === key);
  }
  relay.projectDirectoryIdentity = directory => inspect(localDirectory(directory))?.identity || null;

  relay.assertSessionProjectReady = (session, requireExisting = false) => {
    if (!session?.project) return;
    const registered = projectsAt(session.project)[0];
    const expected = registered?.directoryIdentity || session.projectDirectoryIdentity;
    // Legacy sessions can also use engine-managed paths. Only enforce a
    // previously observed local binding or an explicitly registered project.
    if (!expected && !registered && !requireExisting) return;
    const directory = localDirectory(session.project);
    if (!directory) return;
    const current = inspect(directory);
    if (current.status !== "ready" && (expected || ["missing", "unavailable"].includes(current.status))) {
      throw fail(409, "项目文件夹不可用，请在项目菜单选择“重新关联文件夹”，原对话已保留", "PROJECT_PATH_UNAVAILABLE");
    }
    if (expected && (current.identity !== expected || session.projectDirectoryIdentity && session.projectDirectoryIdentity !== expected)) {
      throw fail(409, "原路径下的文件夹已更换，请在项目菜单重新关联并确认文件夹", "PROJECT_PATH_REPLACED");
    }
  };

  function assertIdle(session) {
    const id = session.id;
    relay.assertSessionContentAvailable(id);
    const recovery = session.unverifiedRestartRecovery;
    const restartPending = recovery && (recovery.workflowTaskId || recovery.threadHasActiveTurn ||
      !session.messages.some(m => m.id === recovery.messageId && m.executionEnded === true));
    if (relay.projectMenuActive(id) || relay.isSessionPreparing(id) || relay.taskRestartHolds?.(id) ||
        restartPending || steerBlocked(session) ||
        Object.values(session.steerDeliveries || {}).some(r => ["submitting", "unknown"].includes(r?.state)) ||
        relay.runtimes.get(id)?.releasing && !relay.runtimes.get(id).releaseError) {
      throw fail(409, "项目仍有运行、排队或待确认的任务，请结束后再关联文件夹");
    }
    if (relay.panelWorkspace?.hasTerminals(id) || relay.managedBrowser?.entries?.has(id) && relay.managedBrowser.state(id).status !== "closed") {
      throw fail(409, "请先关闭该项目对话中的终端和受管浏览器");
    }
  }

  function rebind(session, directory, directoryIdentity, stamp) {
    const native = { ...session.nativeIds };
    if (session.nativeId) native[session.engine] = session.nativeId;
    const references = new Map((session.relocatedHistories || []).map(r => [r.id, r]));
    for (const ref of [...Object.values(session.nativeHistories || {}), session.nativeHistory]) {
      if (!ref?.id) continue;
      references.set(ref.id, { ...ref, canResume: false, project: ref.project || session.project });
      native[ref.engine] ||= ref.nativeId;
    }
    const archive = [...(session.archivedNativeIds || [])];
    const remember = (engine, nativeId) => {
      if (!nativeId || archive.some(r => r.engine === engine && r.nativeId === nativeId)) return;
      archive.push({ engine, nativeId, archivedAt: stamp, reason: "project_relocation" });
    };
    for (const [engine, nativeId] of Object.entries(native)) remember(engine, nativeId);
    for (const binding of Object.values(session.piBindingsBySource || {})) remember("pi", binding?.nativeId);

    if (session.messages.length || native[session.engine]) {
      // Never sample files from a replacement directory for a prior turn.
      const messages = session.messages.map(m => m.nativeHistoryId && m.status === "done" ? { ...m, status: "completed" } : m);
      const capsule = handoff({ ...session, messages, project: null }, session.engine, native[session.engine] || null,
        session.groupLane?.memberId || session.groupParentMemberId || session.memberId || null,
        state.settings.shareContext !== false, "project_relocation");
      capsule.text = "项目文件夹已重新关联。历史绝对路径可能失效，请以本轮工作目录和当前文件为准。\n" + capsule.text;
      const ref = relay.nativeHistoryBinding(session, session.engine);
      if (ref?.mode === "reference" && ref.nativeId === native[session.engine] && same(ref.project, session.project)
          && !session.spaceId && !session.messages.some(m => m.nativeHistoryId || m.role === "agent" && m.status === "completed")) {
        capsule.relocatedSourceId = ref.id;
      } else if (session.pendingHandoffCapsule?.relocatedSourceId && !session.spaceId &&
                 session.pendingHandoffCapsule.toBinding?.engine === session.engine) {
        capsule.relocatedSourceId = session.pendingHandoffCapsule.relocatedSourceId;
        capsule.fromBinding = session.pendingHandoffCapsule.fromBinding;
      }
      session.pendingHandoffCapsule = capsule;
    }
    if (archive.length) session.archivedNativeIds = archive;
    if (references.size) session.relocatedHistories = [...references.values()];
    session.nativeId = null;
    session.nativeIds = Object.fromEntries(Object.keys(native).map(key => [key, null]));
    for (const key of ["nativeHistory", "nativeHistories", "piBindingsBySource", "piModelSwitch", "piSourceRebind", "antigravityProfileNativeId"]) delete session[key];
    if (session.piBinding) session.piBinding = { ...session.piBinding, project: directory };
    session.contextCursors = {};
    session.project = directory;
    session.projectDirectoryIdentity = directoryIdentity;
    session.bindingSwitchSeq = (session.bindingSwitchSeq || 0) + 1;
    session.projectRelocationSeq = session.bindingSwitchSeq;
    relay.touchSession(session);
  }

  relay.relocateProject = async function relocateProject(body) {
    if (!body || typeof body !== "object" || Array.isArray(body) ||
        Object.keys(body).some(key => !["expectedPath", "path"].includes(key))) throw fail(400, "关联目录参数无效");
    const old = localDirectory(body.expectedPath), manual = Object.hasOwn(body, "path");
    let target = manual ? localDirectory(body.path) : null;
    if (!old || manual && !target) throw fail(400, "请选择本机项目文件夹的绝对路径");
    const [project, duplicate] = projectsAt(old), all = sessionsAt(old);
    // Completed managed children describe a past parent turn. Their origin
    // is immutable and they cannot independently receive a new task.
    const sessions = all.filter(s => !s.managedOrigin);
    if (!project && !sessions.length) throw fail(404, "未找到该路径的项目或对话，请先打开要继续的对话");
    if (duplicate || project?.trashedAt || project?.purgedAt) throw fail(409, "项目登记重复或已移入回收站，请先核对项目");
    relay.assertProjectContentAvailable(old);
    const ids = new Set([project?.directoryIdentity, ...sessions.map(s => s.projectDirectoryIdentity)].filter(Boolean));
    const expected = ids.size === 1 ? [...ids][0] : null;
    const current = inspect(old);
    const schedules = () => Object.values(state.schedules || {}).filter(r => same(r.project, old));
    const result = (status, value = project || { path: old }) => ({
      status, project: value, sessionCount: sessions.length,
      scheduleCount: schedules().length,
    });
    if (!manual || same(target, old)) {
      if (current.status === "ready" && (!ids.size || ids.size === 1 && current.identity === expected)) {
        // Enrol older installations on first explicit local check, never on GET.
        const owners = project ? [project] : sessions;
        const key = project ? "directoryIdentity" : "projectDirectoryIdentity";
        const unknown = owners.filter(owner => !owner[key]);
        if (unknown.length && current.identity) {
          relay.assertPersistenceWritable();
          if (!project) for (const session of unknown) relay.assertSessionContentAvailable(session.id);
          for (const owner of unknown) owner[key] = current.identity;
          try { relay.saveNow(); } catch (error) {
            for (const owner of unknown) delete owner[key];
            throw error;
          }
        }
        return result("unchanged");
      }
      if (!manual && current.status === "unavailable") throw fail(409, "原项目文件夹不可访问，请检查路径或访问权限", "PROJECT_PATH_UNAVAILABLE");
      if (!manual && current.status === "unsafe" && !expected) throw fail(400, "无法自动核对目录链接，请选择本机实际文件夹");
      if (!manual && current.status !== "missing") return result("replaced");
    }

    const revisions = new Map(all.map(s => [s, s.rev]));
    if (!manual) {
      target = await findRenamed(old, expected);
      if (!target) return result("missing");
    }
    const destination = inspect(target);
    if (destination.status !== "ready") throw fail(400, "请选择存在且可访问的本机文件夹，不支持链接或目录联接");
    if (!manual && destination.identity !== expected) throw changed();

    function validate() {
      relay.assertPersistenceWritable();
      if (relay.closing || relay.appExitScheduled || projectsAt(old)[0] !== project || project?.trashedAt || project?.purgedAt ||
          sessionsAt(old).length !== all.length || all.some(s => state.sessions[s.id] !== s ||
            !same(s.project, old) || s.rev !== revisions.get(s))) throw changed();
      if (!same(target, old) && (projectsAt(target).length || sessionsAt(target).some(s => !s.managedOrigin))) {
        throw fail(409, "目标文件夹已有其他项目或对话，未合并，请核对目标目录");
      }
      for (const directory of [old, target]) {
        relay.assertProjectContentAvailable(directory);
        relay.assertRevertProjectAvailable(directory);
      }
      for (const session of all) {
        assertIdle(session);
        if (!session.managedOrigin && session.spaceId) resolveSessionSpace(relay, session, { project: target });
      }
    }
    validate();
    for (const session of sessions) {
      if (!relay.runtimes.has(session.id)) continue;
      assertIdle(session);
      const closed = await relay._closeRuntime(session.id, { retainOnUnverified: true });
      if (closed?.cleanupVerified === false) throw fail(409, "旧运行环境尚未确认退出，请稍后再试");
    }
    // No await after the final checks. Retain object identity for live sessions
    // and restore every touched field if the synchronous durability fence fails.
    validate();
    const latest = inspect(target), source = inspect(old);
    if (sessions.some(s => relay.runtimes.has(s.id)) || latest.status !== "ready" ||
        latest.identity !== destination.identity || source.status !== current.status || source.identity !== current.identity) throw changed();
    const stamp = relay.now(), defaultProject = state.settings.defaultProject;
    const next = normalizeProject({ ...(project || { id: newId("p"), createdAt: stamp }), path: target,
      label: project?.label === path.basename(old) ? path.basename(target) : project?.label,
      directoryIdentity: latest.identity, updatedAt: stamp });
    const snapshots = sessions.map(s => ({ ...s }));
    const unboundSchedules = schedules().filter(r => !r.projectDirectoryIdentity);
    try {
      for (const session of sessions) rebind(session, target, latest.identity, stamp);
      // Do not redirect unattended work, even if the old path is reused.
      for (const rec of unboundSchedules) rec.projectDirectoryIdentity = expected || "unverified";
      state.projects[next.id] = next;
      if (same(defaultProject, old)) state.settings.defaultProject = target;
      relay.saveNow();
    } catch (error) {
      for (const rec of unboundSchedules) delete rec.projectDirectoryIdentity;
      if (project) state.projects[project.id] = project;
      else delete state.projects[next.id];
      state.settings.defaultProject = defaultProject;
      sessions.forEach((s, index) => {
        const before = snapshots[index];
        for (const key of Object.keys(s)) if (!Object.hasOwn(before, key)) delete s[key];
        Object.assign(s, before);
      });
      throw error;
    }
    for (const session of sessions) relay.emitSession(session, { changedMessageIds: [] });
    return result("relocated", next);
  };
}

module.exports = { attachProjectRelocation };
