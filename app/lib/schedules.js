"use strict";

/*
 * 定时自动化（schedules）：持久化在 store.state.schedules（{id: 记录}）。
 * - 服务运行期间每 30 秒检查一次到期项；时间按服务器本地时区计算。
 * - 服务停止期间错过的不补跑：启动时把已过期的 nextRunAt 直接推到下一次。
 *   运行中因睡眠等原因晚于到期时间超过 10 分钟才检查到的，同样视为错过，只推算下一次。
 * - 到期时按 sessionMode 新建会话（标题 = 名称 + 本地日期时间）或复用会话；
 *   target=agent 走全局任务队列，target=team 按 settings.teams 展开成工作流并自动开始。
 * - --no-model-calls 时不派发，记录一条 status:"skipped" 的运行。
 * - 时钟与定时器可注入：createRelay({ schedules: { now, setInterval, clearInterval, tickMs, timer:false } })。
 */

const fs = require("fs");
const path = require("path");
const { newId, isExecutionMode } = require("./store");
const { findTeam, expandTeamSteps } = require("./teams");
const { createOsScheduler } = require("./os-scheduler");

const SCHEDULE_KINDS = new Set(["daily", "weekdays", "weekly", "interval"]);
const SESSION_MODES = new Set(["new", "reuse"]);
const TICK_MS = 30_000;
const MIN_INTERVAL_MINUTES = 10;
const MAX_INTERVAL_MINUTES = 43_200;
const MAX_RUNS = 20;
const MAX_SCHEDULES = 100;
const MISSED_GRACE_MS = 10 * 60_000;
const DEDUPE_MS = 90_000;
const CATCHUP_WINDOW_MS = 24 * 60 * 60_000;
const NAME_MAX = 80;
const PROMPT_MAX = 20_000;
const DEFAULT_NAME = "定时任务";
const WEEKDAYS = [1, 2, 3, 4, 5];
/* 这些状态的运行会随任务/工作流的最新状态更新（失败或中断后被用户继续，也能变成 completed） */
const TRACKED_RUN = new Set(["running", "paused", "interrupted", "failed"]);
const OPEN_RUN = new Set(["running", "paused"]);

function fail(status, message) {
  const err = new Error(message);
  err.statusCode = status;
  return err;
}

function plainObject(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}

function hasOwn(obj, key) {
  return Boolean(obj && Object.prototype.hasOwnProperty.call(obj, key));
}

function clone(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

function iso(ms) {
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

function localStamp(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function isDirectory(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch (_) {
    return false;
  }
}

function samePath(a, b) {
  if (!a || !b) return false;
  const x = path.resolve(String(a));
  const y = path.resolve(String(b));
  return process.platform === "win32" ? x.toLowerCase() === y.toLowerCase() : x === y;
}

function parseTime(raw) {
  const m = String(raw == null ? "" : raw).trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) return null;
  return `${pad2(h)}:${pad2(min)}`;
}

function normalizeScheduleSpec(raw) {
  const src = plainObject(raw);
  if (!src) throw fail(400, "schedule 必须是对象");
  const kind = String(src.kind || "").trim();
  if (!SCHEDULE_KINDS.has(kind)) throw fail(400, "schedule.kind 只能是 daily、weekdays、weekly 或 interval");
  if (kind === "interval") {
    const every = Number(src.everyMinutes);
    if (!Number.isInteger(every) || every < MIN_INTERVAL_MINUTES || every > MAX_INTERVAL_MINUTES) {
      throw fail(400, `schedule.everyMinutes 必须是 ${MIN_INTERVAL_MINUTES} 到 ${MAX_INTERVAL_MINUTES} 之间的整数（分钟）`);
    }
    return { kind, time: null, days: [], everyMinutes: every };
  }
  const time = parseTime(src.time);
  if (!time) throw fail(400, "schedule.time 必须是 HH:MM（00:00 到 23:59）");
  if (kind === "daily") return { kind, time, days: [], everyMinutes: null };
  if (kind === "weekdays") return { kind, time, days: WEEKDAYS.slice(), everyMinutes: null };
  const rawDays = Array.isArray(src.days) ? src.days : [];
  const days = [];
  for (const item of rawDays) {
    const d = typeof item === "string" && item.trim() ? Number(item) : item;
    if (!Number.isInteger(d) || d < 0 || d > 6) throw fail(400, "schedule.days 只能包含 0 到 6（0=周日）");
    if (!days.includes(d)) days.push(d);
  }
  if (!days.length) throw fail(400, "weekly 需要 schedule.days（0=周日 … 6=周六）");
  days.sort((a, b) => a - b);
  return { kind, time, days, everyMinutes: null };
}

/* 下一次运行时间：严格晚于 fromMs；按服务器本地时区 */
function computeNextRun(spec, fromMs) {
  if (!spec || !Number.isFinite(fromMs)) return null;
  if (spec.kind === "interval") {
    const every = Number(spec.everyMinutes);
    return Number.isFinite(every) && every > 0 ? fromMs + every * 60_000 : null;
  }
  const time = parseTime(spec.time);
  if (!time) return null;
  const [h, m] = time.split(":").map(Number);
  const from = new Date(fromMs);
  for (let offset = 0; offset <= 8; offset += 1) {
    const candidate = new Date(from.getFullYear(), from.getMonth(), from.getDate() + offset, h, m, 0, 0);
    const ms = candidate.getTime();
    if (ms <= fromMs) continue;
    const dow = candidate.getDay();
    if (spec.kind === "weekdays" && (dow === 0 || dow === 6)) continue;
    if (spec.kind === "weekly" && !(Array.isArray(spec.days) && spec.days.includes(dow))) continue;
    return ms;
  }
  return null;
}

/* 到期（dueMs <= nowMs）后的下一次：interval 保持原相位，其余取 now 之后的下一个时点 */
function nextAfterDue(spec, dueMs, nowMs) {
  if (spec && spec.kind === "interval") {
    const every = Number(spec.everyMinutes) * 60_000;
    if (!Number.isFinite(every) || every <= 0) return null;
    const k = Math.floor(Math.max(0, nowMs - dueMs) / every) + 1;
    return dueMs + k * every;
  }
  return computeNextRun(spec, Math.max(nowMs, dueMs));
}

function optionalText(value, field) {
  if (value == null || value === "") return null;
  if (typeof value !== "string") throw fail(400, `${field} 必须是字符串或 null`);
  return value.trim() || null;
}

function normalizeTarget(raw, ctx) {
  const src = plainObject(raw);
  if (!src) throw fail(400, "target 必须是对象");
  const check = Boolean(ctx && ctx.checkRefs);
  if (src.type === "team") {
    const teamId = String(src.teamId == null ? "" : src.teamId).trim();
    if (!teamId) throw fail(400, "target.teamId 必填");
    if (check && !findTeam(ctx.settings, teamId)) throw fail(400, `团队不存在：${teamId}`);
    return { type: "team", teamId };
  }
  if (src.type !== "agent") throw fail(400, "target.type 只能是 agent 或 team");
  const engine = String(src.engine == null ? "" : src.engine).trim();
  if (!engine) throw fail(400, "target.engine 必填");
  if (check && typeof ctx.engineAllowed === "function" && !ctx.engineAllowed(engine)) {
    throw fail(400, `Agent 不可用：${engine}`);
  }
  const mode = src.executionMode == null || src.executionMode === "" ? null : src.executionMode;
  if (mode && !isExecutionMode(mode)) throw fail(400, "target.executionMode 只能是 read-only、project 或 full");
  return {
    type: "agent",
    engine,
    model: optionalText(src.model, "target.model"),
    effort: optionalText(src.effort, "target.effort"),
    executionMode: mode,
  };
}

function normalizeRun(raw) {
  const src = plainObject(raw);
  if (!src) return null;
  return {
    id: String(src.id || newId("run")),
    at: src.at ? String(src.at) : null,
    trigger: src.trigger === "manual" ? "manual" : "schedule",
    status: String(src.status || "failed"),
    taskId: src.taskId ? String(src.taskId) : null,
    workflowId: src.workflowId ? String(src.workflowId) : null,
    sessionId: src.sessionId ? String(src.sessionId) : null,
    error: String(src.error || ""),
    finishedAt: src.finishedAt ? String(src.finishedAt) : null,
  };
}

/* 读取已保存记录：宽松修复，结构坏掉的定时任务保留但停用 */
function normalizeStoredSchedule(raw, idHint) {
  const src = plainObject(raw);
  if (!src) return null;
  const id = String(src.id || idHint || "").trim();
  if (!id) return null;
  let valid = true;
  let schedule;
  let target;
  try {
    schedule = normalizeScheduleSpec(src.schedule);
  } catch (_) {
    schedule = { kind: "daily", time: "09:00", days: [], everyMinutes: null };
    valid = false;
  }
  try {
    target = normalizeTarget(src.target, { checkRefs: false });
  } catch (_) {
    target = { type: "agent", engine: "codex", model: null, effort: null, executionMode: null };
    valid = false;
  }
  const project = String(src.project || "").trim();
  const prompt = String(src.prompt || "").trim();
  if (!project || !path.isAbsolute(project) || !prompt) valid = false;
  const sessionMode = SESSION_MODES.has(src.sessionMode) ? src.sessionMode : "new";
  const runs = (Array.isArray(src.runs) ? src.runs : []).map(normalizeRun).filter(Boolean).slice(0, MAX_RUNS);
  return {
    id,
    name: String(src.name || DEFAULT_NAME).trim().slice(0, NAME_MAX) || DEFAULT_NAME,
    project,
    ...(src.projectDirectoryIdentity ? { projectDirectoryIdentity: src.projectDirectoryIdentity } : {}),
    target,
    prompt,
    schedule,
    sessionMode,
    sessionId: sessionMode === "reuse" && src.sessionId ? String(src.sessionId) : null,
    catchUp: src.catchUp === true,
    enabled: valid && src.enabled !== false,
    nextRunAt: src.nextRunAt ? String(src.nextRunAt) : null,
    lastRun: runs[0] ? { ...runs[0] } : (normalizeRun(src.lastRun) || null),
    runs,
    createdAt: src.createdAt ? String(src.createdAt) : null,
    updatedAt: src.updatedAt ? String(src.updatedAt) : null,
  };
}

function taskRunState(task) {
  switch (task.status) {
    case "completed": return { status: "completed", error: "" };
    case "failed": return { status: "failed", error: task.error || "任务失败" };
    case "cancelled": return { status: "cancelled", error: task.error || "" };
    case "interrupted": return { status: "interrupted", error: task.error || "任务被中断" };
    case "paused": return { status: "interrupted", error: task.error || "任务未执行" };
    default: return { status: "running", error: "" };
  }
}

function workflowRunState(wf) {
  if (wf.status === "completed") return { status: "completed", error: "" };
  if (wf.status === "cancelled") return { status: "cancelled", error: wf.error || "" };
  if (wf.status === "paused") {
    const step = Array.isArray(wf.steps) ? wf.steps[wf.currentStep] : null;
    if (step && step.status === "failed") return { status: "failed", error: step.error || wf.error || "步骤失败" };
    if (step && step.status === "paused") return { status: "interrupted", error: step.error || wf.error || "步骤被中断" };
    return { status: "paused", error: wf.error || "" };
  }
  return { status: "running", error: "" };
}

function attachSchedules(relay, options) {
  if (!relay) throw new Error("relay required");
  if (relay._schedules) return relay;
  const store = relay.store;
  if (!store || !store.state) throw new Error("relay.store is required");
  const opts = plainObject(options && options.schedules) || {};
  const clock = typeof opts.now === "function" ? () => Number(opts.now()) : () => Date.now();
  const setTimer = typeof opts.setInterval === "function" ? opts.setInterval : setInterval;
  const clearTimer = typeof opts.clearInterval === "function" ? opts.clearInterval : clearInterval;
  const tickMs = Number.isFinite(opts.tickMs) && opts.tickMs > 0 ? opts.tickMs : TICK_MS;
  const graceMs = Number.isFinite(opts.missedGraceMs) && opts.missedGraceMs >= 0 ? opts.missedGraceMs : MISSED_GRACE_MS;
  if (!plainObject(store.state.schedules)) store.state.schedules = {};
  const schedules = () => store.state.schedules;
  const preparations = new Set();

  function persist() {
    if (typeof relay.saveNow === "function") relay.saveNow();
    else store.save();
  }

  function persistSoon() {
    if (typeof relay.saveSoon === "function") relay.saveSoon();
    else persist();
  }

  function getRec(id) {
    const key = String(id == null ? "" : id);
    if (!hasOwn(schedules(), key)) throw fail(404, "定时任务不存在");
    return schedules()[key];
  }

  function syncLastRun(rec) {
    rec.lastRun = rec.runs && rec.runs[0] ? { ...rec.runs[0] } : null;
  }

  function publicSchedule(rec) {
    return clone(rec);
  }

  function latestTask(taskId) {
    let task = hasOwn(store.state.tasks, taskId) ? store.state.tasks[taskId] : null;
    const visited = new Set();
    while (task && task.resumedBy && hasOwn(store.state.tasks, task.resumedBy) && !visited.has(task.id)) {
      visited.add(task.id);
      task = store.state.tasks[task.resumedBy];
    }
    return task;
  }

  /* 让运行记录跟上任务/工作流的实际状态；返回是否有变化 */
  function reconcileRun(run) {
    if (!run || !TRACKED_RUN.has(run.status)) return false;
    let next = null;
    if (run.workflowId) {
      const wf = hasOwn(store.state.workflows, run.workflowId) ? store.state.workflows[run.workflowId] : null;
      if (wf) next = workflowRunState(wf);
      else if (OPEN_RUN.has(run.status)) next = { status: "interrupted", error: "工作流记录已不存在" };
    } else if (run.taskId) {
      const task = latestTask(run.taskId);
      if (task) next = taskRunState(task);
      else if (OPEN_RUN.has(run.status)) next = { status: "interrupted", error: "任务记录已不存在" };
    }
    if (!next) return false;
    if (next.status === run.status && next.error === (run.error || "")) return false;
    run.status = next.status;
    run.error = next.error;
    run.finishedAt = OPEN_RUN.has(next.status) ? null : iso(clock());
    return true;
  }

  function reconcileAll() {
    let changed = false;
    for (const rec of Object.values(schedules())) {
      if (!rec || !Array.isArray(rec.runs)) continue;
      let recChanged = false;
      for (const run of rec.runs) {
        if (reconcileRun(run)) recChanged = true;
      }
      if (recChanged) {
        syncLastRun(rec);
        changed = true;
      }
    }
    return changed;
  }

  function resolveSession(rec, engine, atMs, execMode) {
    if (rec.sessionMode === "reuse" && rec.sessionId && hasOwn(store.state.sessions, rec.sessionId)) {
      const existing = store.state.sessions[rec.sessionId];
      if (existing && samePath(existing.project, rec.project)) return relay.getSession(existing.id);
    }
    const body = { project: rec.project, engine, title: `${rec.name} ${localStamp(atMs)}` };
    if (rec.target.type === "agent") {
      if (rec.target.model) body.model = rec.target.model;
      if (rec.target.effort) body.effort = rec.target.effort;
      if (execMode) body.executionMode = execMode;
    }
    const session = relay.createSession(body);
    if (rec.sessionMode === "reuse") rec.sessionId = session.id;
    return session;
  }

  function dispatch(rec, run, atMs) {
    if (!rec.project || !path.isAbsolute(rec.project) || !isDirectory(rec.project)) {
      throw new Error(`项目路径不存在或不是目录：${rec.project}`);
    }
    if (rec.projectDirectoryIdentity && rec.projectDirectoryIdentity !== relay.projectDirectoryIdentity(rec.project)) {
      throw new Error("项目已重新关联，原路径下的目录身份无法确认，请在定时任务中重新选择项目文件夹");
    }
    relay.assertSessionProjectReady?.({ project: rec.project });
    let team = null;
    let steps = null;
    let engine;
    let execMode = null;
    if (rec.target.type === "team") {
      team = findTeam(store.state.settings, rec.target.teamId);
      if (!team) throw new Error(`团队不存在：${rec.target.teamId}`);
      steps = expandTeamSteps(team, rec.prompt).map((s) => ({
        ...s,
        executionMode: s.executionMode || "full",
      }));
      if (!steps.length) throw new Error("团队模板没有步骤");
      engine = steps[0].engine;
    } else {
      engine = rec.target.engine;
      // 无人值守定时任务默认使用完全自主执行（full；dsh 使用 native），绝不静默降级为只读或逐项人工审批导致挂死
      execMode = rec.target.executionMode || (engine === "dsh" ? "native" : "full");
    }
    const session = resolveSession(rec, engine, atMs, execMode);
    run.sessionId = session.id;
    if (team) {
      const body = {
        sessionId: session.id,
        name: team.name,
        goal: rec.prompt,
        teamId: team.id,
        steps,
        autoStart: true,
      };
      if (steps.some(step => [...(step.requirements?.skillNames || []), ...(step.requirements?.mcpServerNames || [])]
        .some(name => name.startsWith("mhcap_")))) {
        // The scheduler has no open composer to prepare project-local capabilities.
        // Link this persisted run to the same workflow even if the process exits during create.
        body.clientRequestId = run.id;
        return body;
      }
      run.workflowId = relay.createWorkflow(body).id;
      return;
    }
    const body = { sessionId: session.id, text: rec.prompt, engine, attachments: [], keepDraft: true, executionMode: execMode };
    if (rec.target.model) body.model = rec.target.model;
    if (rec.target.effort) body.effort = rec.target.effort;
    const task = relay.enqueueTask(body);
    run.taskId = task.id;
  }

  function recentScheduledRun(rec, atMs) {
    return (rec.runs || []).find((r) => {
      if (!r || r.trigger !== "schedule" || r.status === "skipped") return false;
      const t = Date.parse(r.at || "");
      return Number.isFinite(t) && Math.abs(atMs - t) < DEDUPE_MS;
    });
  }

  function recoverPendingRun(run, error) {
    const accepted = Object.values(store.state.workflows || {}).find(wf =>
      wf.sessionId === run.sessionId && wf.clientRequestId === run.id);
    if (accepted) {
      run.workflowId = accepted.id;
      reconcileRun(run);
    } else {
      run.status = error ? "failed" : "interrupted";
      run.error = error?.message || "团队能力核对已中断，工作流未派发";
      run.finishedAt = iso(clock());
    }
  }

  async function prepareTeam(rec, run, body) {
    try {
      await relay.prepareWorkflowCapabilities(body);
      if (!rec.runs.includes(run) || schedules()[rec.id] !== rec) return;
      if (relay.closing || closed) recoverPendingRun(run);
      else run.workflowId = relay.createWorkflow(body).id;
    } catch (error) {
      if (!rec.runs.includes(run) || schedules()[rec.id] !== rec) return;
      recoverPendingRun(run, error);
    }
    syncLastRun(rec);
    if (relay.persistControlState) relay.persistControlState();
    else persist();
  }

  function fire(rec, trigger) {
    const atMs = clock();
    const run = {
      id: newId("run"),
      at: iso(atMs),
      trigger,
      status: "running",
      taskId: null,
      workflowId: null,
      sessionId: null,
      error: "",
      finishedAt: null,
    };
    let prepareBody;
    try {
      if (relay.noModelCalls) {
        run.status = "skipped";
        run.error = "已禁用模型调用（--no-model-calls），本次未派发";
      } else if (trigger === "schedule" && !rec.enabled) {
        // An already queued Windows runner can outlive a disabled schedule.
        run.status = "skipped";
        run.error = "定时任务已停用，本次未派发";
      } else if (trigger === "schedule" && (rec.runs || []).some((r) => r && r.status === "running")) {
        run.status = "skipped";
        run.error = "上一次运行尚未结束，本次跳过";
      } else if (trigger === "schedule" && recentScheduledRun(rec, atMs)) {
        run.status = "skipped";
        run.error = "本周期已触发过一次，自动去重跳过";
      } else {
        prepareBody = dispatch(rec, run, atMs);
      }
    } catch (err) {
      run.status = "failed";
      run.error = String(err && err.message ? err.message : err);
    }
    if (run.status !== "running") run.finishedAt = iso(clock());
    rec.runs = [run, ...(Array.isArray(rec.runs) ? rec.runs : [])].slice(0, MAX_RUNS);
    syncLastRun(rec);
    persist();
    if (prepareBody) {
      const work = prepareTeam(rec, run, prepareBody);
      preparations.add(work);
      void work.then(() => preparations.delete(work), error => {
        preparations.delete(work);
        // saveNow also raises the store's durability warning for the UI.
        relay.recordRuntimeWarning?.(run.sessionId, error.code || "SCHEDULE_RUN_SAVE_FAILED");
      });
    }
    return run;
  }

  let closed = false;

  function tick() {
    if (closed) return [];
    const nowMs = clock();
    let changed = reconcileAll();
    const fired = [];
    for (const rec of Object.values(schedules())) {
      if (!rec || !rec.enabled) continue;
      const due = Date.parse(rec.nextRunAt || "");
      if (!Number.isFinite(due)) {
        rec.nextRunAt = iso(computeNextRun(rec.schedule, nowMs));
        changed = true;
        continue;
      }
      if (due > nowMs) continue;
      rec.nextRunAt = iso(nextAfterDue(rec.schedule, due, nowMs));
      changed = true;
      const lateMs = nowMs - due;
      const limitMs = rec.catchUp === true ? CATCHUP_WINDOW_MS : graceMs;
      if (lateMs > limitMs) continue;
      fired.push(clone(fire(rec, "schedule")));
    }
    if (changed) persist();
    return fired;
  }

  function validateInput(src, existing) {
    const base = existing || {};
    const creating = !existing;
    const ctx = {
      checkRefs: true,
      settings: store.state.settings,
      engineAllowed: typeof relay._engineAllowed === "function" ? (engine) => relay._engineAllowed(engine) : null,
    };

    let name = base.name || DEFAULT_NAME;
    if (hasOwn(src, "name")) name = String(src.name == null ? "" : src.name).trim().slice(0, NAME_MAX) || DEFAULT_NAME;

    let project = base.project || "";
    if (creating || hasOwn(src, "project")) {
      project = String(src.project == null ? "" : src.project).trim();
      if (!project || !path.isAbsolute(project)) throw fail(400, "project 必须是项目的绝对路径");
      if (!isDirectory(project)) throw fail(400, "project 路径不存在或不是目录");
    }

    let target = base.target;
    if (creating || hasOwn(src, "target")) {
      const incoming = plainObject(src.target);
      const merge = !creating && incoming && (!incoming.type || incoming.type === base.target.type);
      target = normalizeTarget(merge ? { ...base.target, ...incoming } : src.target, ctx);
    }

    let prompt = base.prompt || "";
    if (creating || hasOwn(src, "prompt")) {
      prompt = String(src.prompt == null ? "" : src.prompt).trim();
      if (!prompt) throw fail(400, "prompt 不能为空");
      if (prompt.length > PROMPT_MAX) throw fail(400, `prompt 不能超过 ${PROMPT_MAX} 字`);
    }

    let schedule = base.schedule;
    if (creating || hasOwn(src, "schedule")) {
      const incoming = plainObject(src.schedule);
      schedule = normalizeScheduleSpec(!creating && incoming ? { ...base.schedule, ...incoming } : src.schedule);
    }

    let sessionMode = base.sessionMode || "new";
    if (hasOwn(src, "sessionMode")) {
      if (!SESSION_MODES.has(src.sessionMode)) throw fail(400, "sessionMode 只能是 new 或 reuse");
      sessionMode = src.sessionMode;
    }

    let sessionId = base.sessionId || null;
    const explicitSession = hasOwn(src, "sessionId");
    if (explicitSession) {
      const value = src.sessionId == null || src.sessionId === "" ? null : String(src.sessionId).trim();
      if (value && !hasOwn(store.state.sessions, value)) throw fail(400, "sessionId 对应的会话不存在");
      sessionId = value;
    }
    if (sessionMode !== "reuse") {
      sessionId = null;
    } else if (sessionId) {
      const session = hasOwn(store.state.sessions, sessionId) ? store.state.sessions[sessionId] : null;
      if (!session) sessionId = null;
      else if (!samePath(session.project, project)) {
        if (explicitSession) throw fail(400, "sessionId 对应会话的项目与 project 不一致");
        sessionId = null;
      }
    }

    let enabled = hasOwn(base, "enabled") ? base.enabled !== false : true;
    if (hasOwn(src, "enabled")) {
      if (typeof src.enabled !== "boolean") throw fail(400, "enabled 必须是布尔值");
      enabled = src.enabled;
    }

    let catchUp = hasOwn(base, "catchUp") ? base.catchUp === true : false;
    if (hasOwn(src, "catchUp")) {
      if (typeof src.catchUp !== "boolean") throw fail(400, "catchUp 必须是布尔值");
      catchUp = src.catchUp;
    }

    return { name, project, target, prompt, schedule, sessionMode, sessionId, enabled, catchUp };
  }

  /* ---- 启动：规范化旧记录；catchUp=true 且在 24h 内保留待补跑，否则仅推算下一次 ---- */
  let startupChanged = false;
  const startMs = clock();
  for (const [key, raw] of Object.entries(schedules())) {
    const rec = normalizeStoredSchedule(raw, key);
    if (!rec) {
      delete schedules()[key];
      startupChanged = true;
      continue;
    }
    if (key !== rec.id) delete schedules()[key];
    if (rec.enabled) {
      const due = Date.parse(rec.nextRunAt || "");
      if (!Number.isFinite(due)) rec.nextRunAt = iso(computeNextRun(rec.schedule, startMs));
      else if (due <= startMs) {
        if (rec.catchUp === true && startMs - due <= CATCHUP_WINDOW_MS) {
          // 保留过期的 nextRunAt，等待首次 tick 立即补跑一次（且受 90s 去重保护）
        } else {
          rec.nextRunAt = iso(nextAfterDue(rec.schedule, due, startMs));
        }
      }
    } else {
      rec.nextRunAt = null;
    }
    schedules()[rec.id] = rec;
    for (const run of rec.runs) {
      if (run.status === "running" && !run.taskId && !run.workflowId) {
        recoverPendingRun(run);
        syncLastRun(rec);
      }
    }
    startupChanged = true;
  }
  if (reconcileAll()) startupChanged = true;
  if (startupChanged) persist();

  const unsubscribers = [];
  if (typeof relay.subscribeTaskSettled === "function") {
    unsubscribers.push(relay.subscribeTaskSettled(() => {
      if (reconcileAll()) persistSoon();
    }));
  }
  if (typeof relay.subscribeWorkflows === "function") {
    unsubscribers.push(relay.subscribeWorkflows(() => {
      if (reconcileAll()) persistSoon();
    }));
  }

  let timer = null;
  if (opts.timer !== false) {
    timer = setTimer(() => {
      try { tick(); } catch (_) {}
    }, tickMs);
    if (timer && typeof timer.unref === "function") timer.unref();
  }

  function stop() {
    if (closed) return;
    closed = true;
    if (timer != null) {
      try { clearTimer(timer); } catch (_) {}
      timer = null;
    }
    for (const unsub of unsubscribers) {
      try { unsub(); } catch (_) {}
    }
  }

  const previousClose = relay.closeServices;
  relay.closeServices = async function closeServicesWithSchedules() {
    stop();
    try { await Promise.all([...preparations]); }
    finally { if (typeof previousClose === "function") await previousClose.call(relay); }
  };

  relay.listSchedules = function listSchedules() {
    if (reconcileAll()) persistSoon();
    const items = Object.values(schedules()).filter(Boolean);
    items.sort((a, b) => String(a.createdAt || "").localeCompare(String(b.createdAt || "")));
    return { schedules: items.map(publicSchedule) };
  };

  relay.getSchedule = function getSchedule(id) {
    const rec = getRec(id);
    if (reconcileAll()) persistSoon();
    return publicSchedule(rec);
  };

  /* ---- Windows 系统级定时任务桥接（不依赖应用窗口常驻；测试时钟与 --no-model-calls 时自动关闭） ---- */
  const hasInjectedClock = typeof opts.now === "function";
  const allowOsSync = opts.osSync === true || (opts.osSync !== false && !hasInjectedClock && !relay.noModelCalls);
  const osScheduler = createOsScheduler({
    dataDir: store.dataDir || (options && options.dataDir) || ".",
    piRuntimePath: options && options.piRuntimePath ? options.piRuntimePath : null,
    ...(plainObject(opts.os) || {}),
  });
  let lastOsSyncAt = null;
  let lastOsSyncError = "";

  function isOsSyncEnabled() {
    return Boolean(store.state.settings && store.state.settings.osScheduleSync === true);
  }
  function maybeSyncOneToOs(rec) {
    if (!allowOsSync || !osScheduler.supported || !isOsSyncEnabled()) return;
    const r = osScheduler.syncOne(rec);
    if (r.ok) { lastOsSyncAt = new Date().toISOString(); lastOsSyncError = ""; }
    else if (r.error) lastOsSyncError = r.error;
  }
  function maybeRemoveOneFromOs(id) {
    if (!allowOsSync || !osScheduler.supported || !isOsSyncEnabled()) return;
    const r = osScheduler.removeOne(id);
    if (r.ok) lastOsSyncAt = new Date().toISOString();
    else if (r.error) lastOsSyncError = r.error;
  }

  relay.getScheduleSystemStatus = function getScheduleSystemStatus() {
    const all = Object.values(schedules()).filter(Boolean);
    const enabledSchedules = all.filter((r) => r.enabled);
    let registered = [];
    let queryError = "";
    if (allowOsSync && osScheduler.supported) {
      try { registered = osScheduler.listRegistered(); }
      catch (err) { queryError = err.message; }
    }
    return {
      supported: osScheduler.supported,
      platform: osScheduler.platform,
      noModelCalls: Boolean(relay.noModelCalls),
      canSync: Boolean(allowOsSync && osScheduler.supported),
      enabled: isOsSyncEnabled(),
      registeredCount: registered.length,
      enabledScheduleCount: enabledSchedules.length,
      tasks: registered,
      lastSyncAt: lastOsSyncAt,
      lastError: queryError || lastOsSyncError,
    };
  };

  relay.syncSystemSchedules = function syncSystemSchedules() {
    if (relay.noModelCalls) {
      return { ok: false, noModelCalls: true, error: "当前为仅界面模式（--no-model-calls），请使用正常模式启动后再同步系统定时任务", status: relay.getScheduleSystemStatus() };
    }
    if (!osScheduler.supported) {
      return { ok: false, unsupported: true, error: "当前操作系统暂不支持 Windows 任务计划程序同步", status: relay.getScheduleSystemStatus() };
    }
    if (!plainObject(store.state.settings)) store.state.settings = {};
    store.state.settings.osScheduleSync = true;
    const all = Object.values(schedules()).filter(Boolean);
    const res = osScheduler.syncAll(all);
    lastOsSyncAt = res.syncedAt || new Date().toISOString();
    lastOsSyncError = res.errors && res.errors.length ? res.errors.join("；") : "";
    persist();
    return { ...res, status: relay.getScheduleSystemStatus() };
  };

  relay.uninstallSystemSchedules = function uninstallSystemSchedules() {
    if (!plainObject(store.state.settings)) store.state.settings = {};
    store.state.settings.osScheduleSync = false;
    const res = (allowOsSync && osScheduler.supported) ? osScheduler.uninstallAll() : { ok: true, removed: [], errors: [] };
    lastOsSyncAt = new Date().toISOString();
    lastOsSyncError = res.errors && res.errors.length ? res.errors.join("；") : "";
    persist();
    return { ...res, status: relay.getScheduleSystemStatus() };
  };

  relay.createSchedule = function createSchedule(body) {
    const src = plainObject(body);
    if (!src) throw fail(400, "请求体必须是对象");
    if (Object.keys(schedules()).length >= MAX_SCHEDULES) throw fail(400, `定时任务不能超过 ${MAX_SCHEDULES} 个`);
    const fields = validateInput(src, null);
    const nowMs = clock();
    const rec = {
      id: newId("sch"),
      ...fields,
      nextRunAt: fields.enabled ? iso(computeNextRun(fields.schedule, nowMs)) : null,
      lastRun: null,
      runs: [],
      createdAt: iso(nowMs),
      updatedAt: iso(nowMs),
    };
    schedules()[rec.id] = rec;
    persist();
    maybeSyncOneToOs(rec);
    return publicSchedule(rec);
  };

  relay.patchSchedule = function patchSchedule(id, body) {
    const rec = getRec(id);
    const src = plainObject(body);
    if (!src) throw fail(400, "请求体必须是对象");
    const fields = validateInput(src, rec);
    const scheduleChanged = JSON.stringify(fields.schedule) !== JSON.stringify(rec.schedule);
    const projectChanged = !samePath(rec.project, fields.project);
    const wasEnabled = rec.enabled;
    Object.assign(rec, fields);
    if (projectChanged) delete rec.projectDirectoryIdentity;
    const nowMs = clock();
    if (!rec.enabled) rec.nextRunAt = null;
    else if (scheduleChanged || !wasEnabled || !rec.nextRunAt) rec.nextRunAt = iso(computeNextRun(rec.schedule, nowMs));
    rec.updatedAt = iso(nowMs);
    persist();
    maybeSyncOneToOs(rec);
    return publicSchedule(rec);
  };

  relay.deleteSchedule = function deleteSchedule(id) {
    const rec = getRec(id);
    delete schedules()[rec.id];
    persist();
    maybeRemoveOneFromOs(rec.id);
    return { ok: true };
  };

  relay.runSchedule = function runSchedule(id, runOpts) {
    if (closed || relay.closing) throw fail(409, "定时调度已关闭");
    const rec = getRec(id);
    reconcileAll();
    const trigger = runOpts && runOpts.trigger === "schedule" ? "schedule" : "manual";
    if (trigger === "schedule" && rec.enabled) {
      const nowMs = clock();
      const due = Date.parse(rec.nextRunAt || "");
      if (Number.isFinite(due) && due <= nowMs + 60_000) {
        rec.nextRunAt = iso(nextAfterDue(rec.schedule, due, nowMs));
      } else if (!Number.isFinite(due)) {
        rec.nextRunAt = iso(computeNextRun(rec.schedule, nowMs));
      }
    }
    const run = fire(rec, trigger);
    return { run: clone(run), schedule: publicSchedule(rec) };
  };

  relay.runDueSchedules = tick;
  relay._schedules = { tick, stop, reconcileAll, computeNextRun };
  return relay;
}

module.exports = {
  TICK_MS,
  MIN_INTERVAL_MINUTES,
  MAX_INTERVAL_MINUTES,
  MAX_RUNS,
  MISSED_GRACE_MS,
  attachSchedules,
  computeNextRun,
  nextAfterDue,
  normalizeScheduleSpec,
  normalizeStoredSchedule,
  parseTime,
};
