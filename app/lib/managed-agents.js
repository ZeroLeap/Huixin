"use strict";
const crypto = require("node:crypto");
const { redactString } = require("../../probes/lib/redact");
const { messageResultText } = require("./message-result");
const { validateSpaceExecution } = require("./spaces");
const { effortProblem, resolveReasoning } = require("./pi-model-reasoning");
const { queueBlockers, isWaitingChildrenJob } = require("./tasks");
const MANAGED_ORIGIN = Symbol("managedOrigin");
const MAX_CHILDREN = 32;
const INLINE_CHILD_TEXT_LIMIT = 4000;
const ALLOWED_ROLES = new Set(["explore", "verify", "research", "implement", "worker"]);
const ALLOWED_MODES = new Set(["inherit", "read-only", "project", "full"]);
const MODE_RANK = Object.freeze({ "read-only": 0, project: 1, full: 2 });
const clone = value => JSON.parse(JSON.stringify(value));
const fault = (code, message, statusCode = 409) => Object.assign(new Error(message), { code, statusCode });
const safeError = error => redactString(String(error?.message || error || "")).slice(0, 2000);
const hash = value => crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
function object(value, keys, name) {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(key => !keys.includes(key))) throw fault("MANAGED_INVALID_INPUT", `${name}参数无效`, 400);
  return value;
}
function text(value, name, limit) {
  if (typeof value !== "string" || !value.trim() || value.length > limit || value.includes("\0")) throw fault("MANAGED_INVALID_INPUT", `${name}必须是有界非空文字`, 400);
  return value.trim();
}
function aborted(signal) { if (signal?.aborted) throw fault("MANAGED_CANCELLED", "受管工具已取消"); }
function createManagedAgents(relay) {
  const state = relay.store.state;
  const now = () => relay.now();
  // Retry ownership is process-local. A persisted flag cannot represent a live timer.
  const pendingRetries = new WeakMap();
  let waitEnterSeq = 0;
  function save(session, activity = false) {
    relay.touchSession(session, { activity }); relay.saveNow(); relay.emitSession(session);
  }
  function invocationKey(owner, context) { return hash([owner.id, context.turnId, context.toolCallId]); }
  function ownerOf(sessionId, adapterOf, ctx, signal) {
    aborted(signal);
    const session = relay.getSession(sessionId), job = relay.getJob(sessionId), adapter = adapterOf();
    if (!job || job.adapter !== adapter || job.protocol !== "pi-sdk" || !job.consumeEvents || !job.ranTurn
      || job.stopRequested || job.awaitingConfirmation || relay.closing || session.stopState === "unconfirmed") throw fault("MANAGED_OWNER_INACTIVE", "父任务当前不在可调用工具的已确认轮次");
    if (!ctx || ctx.nativeSessionId !== job.nativeId || ctx.turnId !== job.turnId) throw fault("MANAGED_OWNER_MISMATCH", "工具调用不属于当前父任务轮次");
    text(ctx.toolCallId, "工具调用编号", 512);
    if (["__proto__", "constructor", "prototype"].includes(ctx.toolCallId)) throw fault("MANAGED_INVALID_INPUT", "工具调用编号无效", 400);
    return { session, job, adapter, ctx, key: invocationKey(session, ctx) };
  }
  function assertChildBinding(session, input = {}, options = {}) {
    const origin = session?.managedOrigin;
    if (!origin) return;
    const expected = origin.binding;
    if (!expected) throw fault("MANAGED_BINDING_INVALID", "受管子任务缺少可信归属绑定");
    for (const field of ["engine", "model", "effort", "sourceConnectionId", "sourceConnectionRevision", "accountConnectionId", "project", "spaceId", "memberId"]) {
      const actual = Object.hasOwn(input, field) ? input[field] : session[field];
      if ((actual ?? null) !== (expected[field] ?? null)) throw fault("MANAGED_BINDING_CHANGED", "受管子任务必须保持父任务冻结的模型、目录与来源归属");
    }
    if (Object.hasOwn(input, "managedOrigin") && JSON.stringify(input.managedOrigin) !== JSON.stringify(origin)
      || Object.hasOwn(input, "parentSessionId") && input.parentSessionId !== origin.parentSessionId) throw fault("MANAGED_OWNER_MISMATCH", "不能更改受管子任务归属");
    const mode = Object.hasOwn(input, "executionMode") ? input.executionMode : session.executionMode;
    const expectedMode = expected.executionMode || "read-only";
    if (mode !== expectedMode) {
      throw fault(
        expectedMode === "read-only" ? "MANAGED_READ_ONLY" : "MANAGED_PERMISSION_LOCKED",
        expectedMode === "read-only"
          ? "受管子任务当前冻结为只读，不能升级权限"
          : `受管子任务权限已冻结为 ${expectedMode}，不能越权修改或升级权限`
      );
    }
    if (Object.hasOwn(input, "attachments")) {
      const allowed = origin.imageAttachmentIds || [], requested = input.attachments || [];
      if (!Array.isArray(requested) || JSON.stringify(requested) !== JSON.stringify(allowed)) throw fault("MANAGED_IMAGE_BINDING_CHANGED", "受管子任务附件必须保持当前父轮次已核对图片的可信副本");
    }
    if (options.requireOwner === false) return;
    const parent = state.sessions[origin.parentSessionId], job = relay.getJob(origin.parentSessionId);
    if (!parent || !job || job.turnId !== origin.parentTurnId || job.stopRequested || job.awaitingConfirmation || parent.stopState === "unconfirmed"
      || (parent.permissionRevision || 0) !== origin.parentPermissionRevision) throw fault("MANAGED_OWNER_INACTIVE", "受管子任务的父轮次或权限已改变，不能重新派发");
  }
  function extractChildStructured(rawText, message, status, errText) {
    const clean = typeof rawText === "string" ? rawText.trim() : "";
    const refs = [];
    const pushRef = (val) => {
      const v = String(val || "").trim();
      if (v && v.length <= 240 && !refs.includes(v) && refs.length < 16) refs.push(v);
    };
    for (const item of Array.isArray(message?.execution?.items) ? message.execution.items : []) {
      for (const loc of Array.isArray(item?.locations) ? item.locations : []) {
        if (loc?.path) pushRef(loc.line ? `${loc.path}:${loc.line}` : loc.path);
      }
      for (const read of Array.isArray(item?.reads) ? item.reads : []) {
        if (read?.path) pushRef(read.path);
      }
    }
    const mdLinkRe = /\[[^\]]+\]\(((?:file:\/\/\/)?[^)\s]+)\)/g;
    let m;
    while ((m = mdLinkRe.exec(clean)) && refs.length < 16) pushRef(m[1]);
    if (clean.startsWith("{") && clean.endsWith("}")) {
      try {
        const parsed = JSON.parse(clean);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          if (Array.isArray(parsed.evidenceRefs)) parsed.evidenceRefs.forEach(pushRef);
          return {
            conclusion: typeof parsed.conclusion === "string" ? parsed.conclusion.slice(0, 1200) : clean.slice(0, 800),
            evidenceRefs: refs,
            deliverables: Array.isArray(parsed.deliverables) ? parsed.deliverables.map(x => String(x).slice(0, 300)).slice(0, 12) : [],
            unresolved: Array.isArray(parsed.unresolved) ? parsed.unresolved.map(x => String(x).slice(0, 300)).slice(0, 8)
              : errText ? [errText.slice(0, 400)] : [],
          };
        }
      } catch (_) {}
    }
    const section = (pattern) => {
      const match = pattern.exec(clean);
      if (!match) return "";
      const rest = clean.slice(match.index + match[0].length);
      const next = /\n#{1,3}\s+/.exec(rest);
      return (next ? rest.slice(0, next.index) : rest).trim();
    };
    const bullets = (block, max) => block
      ? block.split(/\r?\n/).map(l => l.replace(/^\s*(?:[-*+]|\d+\.)\s+/, "").trim()).filter(Boolean).slice(0, max).map(s => s.slice(0, 300))
      : [];
    const conclusionSec = section(/(?:^|\n)#{1,3}\s*(?:结论|总结|Conclusion|Summary)[^\n]*\n/i);
    const deliverableSec = section(/(?:^|\n)#{1,3}\s*(?:成果|发现|核查结果|关键发现|Findings|Deliverables)[^\n]*\n/i);
    const unresolvedSec = section(/(?:^|\n)#{1,3}\s*(?:未解决项?|遗留问题|待确认|限制|Unresolved|Open Questions)[^\n]*\n/i);
    const firstPara = clean.split(/\n\s*\n/).map(s => s.trim()).find(Boolean) || "";
    const unresolved = bullets(unresolvedSec, 8);
    if (!unresolved.length && errText) unresolved.push(errText.slice(0, 400));
    if (status !== "completed" && !unresolved.length && status) unresolved.push(`子任务当前状态：${status}`);
    return {
      conclusion: (conclusionSec || firstPara).slice(0, 1200),
      evidenceRefs: refs,
      deliverables: bullets(deliverableSec, 12),
      unresolved,
    };
  }
  function boundedChildText(rawText, sessionId) {
    if (rawText.length <= INLINE_CHILD_TEXT_LIMIT) return { text: rawText, truncated: false };
    const notice = `\n...[中间过程已折叠，全文共 ${rawText.length} 字符；如需读取后续细节请调用 mh_read_agent_result({"sessionId":"${sessionId || ""}","offset":2400,"limit":4000})]...\n`;
    const budget = Math.max(400, INLINE_CHILD_TEXT_LIMIT - notice.length);
    const headLen = Math.min(2400, Math.floor(budget * 0.65));
    const tailLen = Math.max(200, budget - headLen);
    return {
      text: rawText.slice(0, headLen) + notice + rawText.slice(rawText.length - tailLen),
      truncated: true,
    };
  }
  function resolveChildTask(ref, session) {
    let task = ref.taskId && state.tasks[ref.taskId];
    if (!task && session) task = Object.values(state.tasks || {}).find(row => row?.sessionId === session.id && row.input?.clientRequestId === ref.clientRequestId);
    if (task) ref.taskId = task.id;
    return task;
  }
  function childSnapshot(ref, record) {
    const session = ref.sessionId && state.sessions[ref.sessionId];
    const task = resolveChildTask(ref, session);
    const message = task && session?.messages?.find(m => m.id === task.responseMessageId || m.role === "agent" && m.taskId === task.id);
    let status = task?.status || (ref.error ? "failed" : record.recovered ? "not-started" : "preparing");
    let executionEnded = typeof task?.executionEnded === "boolean" ? task.executionEnded : null;
    if (task?.status === "cancelled" || !task?.startedAt && ["paused"].includes(task?.status) || !task && (ref.error || record.recovered)) executionEnded = true;
    if (task?.status === "paused" && !task.startedAt) status = "not-started";
    if (["completed", "failed", "interrupted"].includes(status) && executionEnded !== true) status = "unknown";
    if (session?.stopState === "unconfirmed") { status = "unknown"; executionEnded = null; }
    const rawText = messageResultText(message);
    const childId = session?.id || ref.sessionId || null;
    const errText = safeError(task?.error || message?.error || ref.error || (status === "not-started" ? "服务重启前未启动；没有重放" : status === "unknown" ? "子任务执行是否结束待核对" : ""));
    const inline = boundedChildText(rawText, childId);
    const originBinding = session?.managedOrigin?.binding || ref.binding || null;
    const confirmedModel = message?.confirmedModel || task?.model || session?.model || originBinding?.model || null;
    const confirmedEffort = message?.confirmedEffort || message?.effort || session?.effort || originBinding?.effort || null;
    return {
      index: ref.index,
      title: ref.title || session?.title || null,
      ...(ref.role || session?.managedOrigin?.role ? { role: ref.role || session?.managedOrigin?.role } : {}),
      executionMode: session?.executionMode || originBinding?.executionMode || "read-only",
      sessionId: childId,
      taskId: task?.id || ref.taskId || null,
      status,
      provenance: "host",
      model: confirmedModel,
      effort: confirmedEffort,
      ...(originBinding?.bindingBasis ? { bindingBasis: originBinding.bindingBasis } : {}),
      ...(originBinding?.effortBasis ? { effortBasis: originBinding.effortBasis } : {}),
      ...(task?.queueReason ? { queueReason: clone(task.queueReason) } : {}),
      text: inline.text,
      ...(inline.truncated ? { textTruncated: true, fullTextLength: rawText.length, messageId: message?.id || null, readMoreTool: "mh_read_agent_result" } : {}),
      structured: extractChildStructured(rawText, message, status, errText),
      error: errText,
      executionEnded,
    };
  }
  function snapshot(owner, record) {
    const children = record.children.map(ref => childSnapshot(ref, record));
    const complete = children.every(child => !["queued", "running", "stopping", "preparing"].includes(child.status));
    return { owner: { sessionId: owner.id, turnId: record.parentTurnId }, invocationId: record.id,
      state: children.some(child => child.status === "unknown") ? "unconfirmed" : complete ? children.every(child => child.status === "completed") ? "completed" : "failed" : record.state,
      complete, children };
  }
  function resumeRequestId(ref) { return `${ref.clientRequestId}:resume:${ref.autoResumeCount}`; }
  function recover() {
    let changed = false;
    for (const parent of Object.values(state.sessions || {})) for (const record of Object.values(parent?.managedInvocations || {})) {
      if (!Array.isArray(record?.children)) continue;
      if (["creating", "dispatching", "waiting", "running"].includes(record.state)) {
        record.state = "unconfirmed"; record.recovered = true; changed = true;
      }
      for (const ref of record.children) {
        if (Object.hasOwn(ref, "autoResuming")) { delete ref.autoResuming; changed = true; }
        const child = Object.values(state.sessions).find(s => s?.managedOrigin && s.managedOrigin.invocationId === record.id && s.managedOrigin.parentSessionId === parent.id && s.managedOrigin.index === ref.index);
        if (child && ref.sessionId !== child.id) { ref.sessionId = child.id; changed = true; }
        // enqueueTask may already have persisted the retry before ref.taskId was switched.
        if (child && record.id && record.parentTurnId && child.managedOrigin.parentTurnId === record.parentTurnId
          && typeof ref.clientRequestId === "string" && ref.clientRequestId && Number.isSafeInteger(ref.autoResumeCount) && ref.autoResumeCount > 0) {
          const requestId = resumeRequestId(ref);
          const matches = row => row?.sessionId === child.id && row.input?.clientRequestId === requestId;
          if (!matches(state.tasks?.[ref.taskId])) {
            const retries = Object.values(state.tasks || {}).filter(matches);
            if (retries.length === 1) { ref.taskId = retries[0].id; changed = true; }
          }
        }
        resolveChildTask(ref, ref.sessionId && state.sessions[ref.sessionId]);
      }
    }
    if (changed) relay.saveNow();
  }
  function validateSpec(value) {
    object(value, ["title", "instruction", "inheritCurrentImages", "role", "mode"], "子任务");
    if (value.inheritCurrentImages !== undefined && typeof value.inheritCurrentImages !== "boolean") throw fault("MANAGED_INVALID_INPUT", "是否继承当前轮图片必须为布尔值", 400);
    let role;
    if (value.role !== undefined && value.role !== null && value.role !== "") {
      if (typeof value.role !== "string" || !ALLOWED_ROLES.has(value.role.trim())) throw fault("MANAGED_INVALID_INPUT", "子任务角色仅支持 explore、verify、research、implement 或 worker", 400);
      role = value.role.trim();
    }
    let mode;
    if (value.mode !== undefined && value.mode !== null && value.mode !== "") {
      if (typeof value.mode !== "string" || !ALLOWED_MODES.has(value.mode.trim())) throw fault("MANAGED_INVALID_INPUT", "子任务权限模式仅支持 inherit、read-only、project 或 full", 400);
      mode = value.mode.trim();
    }
    return {
      title: text(value.title, "子任务标题", 80),
      instruction: text(value.instruction, "子任务指令", 4000),
      ...(role ? { role } : {}),
      ...(mode ? { mode } : {}),
      ...(value.inheritCurrentImages !== undefined ? { inheritCurrentImages: value.inheritCurrentImages } : {}),
    };
  }
  function activeJobsSnapshot() {
    const fromScheduler = relay._backendServices?.scheduler?.activeJobs?.();
    if (Array.isArray(fromScheduler)) return fromScheduler.filter(Boolean);
    return relay.jobs instanceof Map ? [...relay.jobs.values()].filter(Boolean) : [];
  }
  function assertNoWaiterCycle(owner, childBindings = [], options = {}) {
    const settings = state.settings || {};
    const baseSessions = state.sessions || {};
    const baseJobs = activeJobsSnapshot();
    const sessionsView = { ...baseSessions };
    const virtualQueuedBySession = new Map();
    const jobs = baseJobs.map(j => ({ ...j }));
    let ownerJobView = jobs.find(j => j.sessionId === owner.session.id);
    if (!ownerJobView && owner.job) {
      ownerJobView = { ...owner.job };
      jobs.push(ownerJobView);
    }
    if (options.willWait && childBindings.length && ownerJobView) {
      const waitSet = new Set(ownerJobView.waitingForChildren ? [...ownerJobView.waitingForChildren] : []);
      childBindings.forEach((bind, idx) => {
        const vid = `__prospective_child_${owner.session.id}_${idx}__`;
        sessionsView[vid] = { id: vid, parentSessionId: owner.session.id, ...bind };
        virtualQueuedBySession.set(vid, bind);
        waitSet.add(vid);
      });
      ownerJobView.waitingForChildren = waitSet;
      ownerJobView.waitingEnteredSeq = Number.MAX_SAFE_INTEGER;
      sessionsView[owner.session.id] = { ...(sessionsView[owner.session.id] || owner.session), stopState: owner.session.stopState || null };
    }
    const jobsBySession = new Map(jobs.map(j => [j.sessionId, j]));
    const waitingJobs = jobs.filter(j => isWaitingChildrenJob(j, sessionsView));
    if (!waitingJobs.some(j => j.sessionId === owner.session.id)) return;

    const tasksList = Object.values(state.tasks || {});
    const queuedTaskFor = (childId) => {
      if (virtualQueuedBySession.has(childId)) return { status: "queued", input: virtualQueuedBySession.get(childId) };
      return tasksList.find(t => t && t.sessionId === childId && ["queued", "running", "stopping"].includes(t.status)) || null;
    };

    const canFinish = new Set();
    for (const j of jobs) {
      if (!isWaitingChildrenJob(j, sessionsView) && sessionsView[j.sessionId]?.stopState !== "unconfirmed") {
        canFinish.add(j.sessionId);
      }
    }
    let progressed = true, childCanFinish;
    while (progressed) {
      progressed = false;
      childCanFinish = new Set();
      for (const w of waitingJobs) {
        for (const cid of w.waitingForChildren || []) {
          if (childCanFinish.has(cid)) continue;
          if (jobsBySession.has(cid)) {
            if (canFinish.has(cid)) childCanFinish.add(cid);
            continue;
          }
          const t = queuedTaskFor(cid);
          if (!t) {
            childCanFinish.add(cid);
            continue;
          }
          const { reason, holders } = queueBlockers(t.input, cid, settings, jobs, sessionsView);
          if (reason === null || (holders.length > 0 && holders.some(h => h && canFinish.has(h.sessionId)))) {
            childCanFinish.add(cid);
          }
        }
      }
      for (const w of waitingJobs) {
        if (canFinish.has(w.sessionId)) continue;
        const awaited = [...(w.waitingForChildren || [])];
        if (awaited.every(cid => childCanFinish.has(cid))) {
          canFinish.add(w.sessionId);
          progressed = true;
        }
      }
    }
    const deadlocked = waitingJobs.filter(w => !canFinish.has(w.sessionId));
    if (!deadlocked.some(w => w.sessionId === owner.session.id)) return;
    deadlocked.sort((a, b) => ((b.waitingEnteredSeq || 0) - (a.waitingEnteredSeq || 0)) || String(b.sessionId).localeCompare(String(a.sessionId)));
    if (deadlocked[0].sessionId === owner.session.id) {
      if (options.queuedRefs) {
        for (const ref of options.queuedRefs) if (!childCanFinish.has(ref.sessionId)) options.blockedTasks.add(ref.taskId);
        if (!options.blockedTasks.size) return;
      }
      throw fault(
        "MANAGED_RESOURCE_DEADLOCK",
        deadlocked.length > 1
          ? "多个等待子任务的父对话已共同占满并发或来源硬限额，子任务无法启动；已退出当前等待以解除跨对话互锁"
          : "父任务占用的来源或账号硬限额不足以启动子任务；请先调整明确的资源限额"
      );
    }
  }
  function assertSelfQuota(owner, childBindings = [], options = {}) {
    const settings = state.settings || {};
    let blockedByParent = false;
    for (const [index, childBind] of childBindings.entries()) {
      if (!childBind) continue;
      const srcId = Object.hasOwn(childBind, "sourceConnectionId") ? childBind.sourceConnectionId : owner.job.sourceConnectionId;
      const accId = Object.hasOwn(childBind, "accountConnectionId") ? childBind.accountConnectionId : owner.job.accountConnectionId;
      const sourceLimit = srcId ? settings.sourceConcurrencyLimits?.[srcId] : null;
      const accountLimit = accId ? settings.accountConcurrencyLimits?.[accId] : null;
      if ((srcId && srcId === owner.job.sourceConnectionId && sourceLimit && sourceLimit <= 1)
        || (accId && accId === owner.job.accountConnectionId && accountLimit && accountLimit <= 1)) {
        blockedByParent = true;
        if (options.queuedRefs) options.blockedTasks.add(options.queuedRefs[index].taskId);
      }
    }
    if (blockedByParent) {
      throw fault("MANAGED_RESOURCE_DEADLOCK", "父任务占用的来源或账号硬限额不足以启动子任务；请先调整明确的资源限额");
    }
    if (options.willWait || options.inWaitFor) {
      assertNoWaiterCycle(owner, childBindings, options);
    }
  }
  function resolveChildBinding(owner, spec = {}) {
    const piDefaults = state.settings?.agentDefaults?.pi || null;
    const roleProfile = spec.role && piDefaults?.subagentRoles?.[spec.role] ? piDefaults.subagentRoles[spec.role] : null;
    const configuredModel = roleProfile?.model || piDefaults?.subagentModel || null;
    const configuredEffort = roleProfile?.effort || piDefaults?.subagentEffort || null;
    const configuredSourceId = roleProfile?.model
      ? (roleProfile.sourceConnectionId || owner.job.sourceConnectionId)
      : piDefaults?.subagentModel
        ? (piDefaults.subagentSourceConnectionId || owner.job.sourceConnectionId)
        : owner.job.sourceConnectionId;
    const configuredRevision = roleProfile?.model
      ? roleProfile.sourceConnectionRevision
      : piDefaults?.subagentModel
        ? piDefaults.subagentSourceConnectionRevision
        : owner.job.sourceConnectionRevision;

    let targetModel = owner.job.model || null;
    let targetSourceId = owner.job.sourceConnectionId || null;
    let targetRevision = owner.job.sourceConnectionRevision || null;
    let bindingBasis = "inherited";
    let targetSource = relay.modelSources?.get(owner.job.sourceConnectionId);

    if (configuredModel) {
      targetModel = configuredModel;
      targetSourceId = configuredSourceId || owner.job.sourceConnectionId || null;
      targetSource = targetSourceId ? relay.modelSources?.get(targetSourceId) : null;
      if (!targetSource || (configuredRevision && targetSource.revision !== configuredRevision)
        || !Array.isArray(targetSource.models) || !targetSource.models.some(m => m && m.id === targetModel)) {
        throw fault("MANAGED_BINDING_CHANGED", `已配置的 Pi 子代理模型或来源（${targetModel}）不可用或版本已改变，拒绝使用未授权渠道`);
      }
      targetRevision = targetSource.revision;
      bindingBasis = roleProfile?.model ? `configured_role:${spec.role}` : "configured_subagent";
    }

    const modelObj = targetSource?.models?.find(m => m && m.id === targetModel) || { id: targetModel || "" };
    let targetEffort = owner.job.effort || null;
    let effortBasis = "inherited_parent";

    if (configuredEffort) {
      if (targetSource) {
        const issue = effortProblem(modelObj, targetSource.api, configuredEffort, { baseUrl: targetSource.baseUrl });
        if (issue) throw fault("MANAGED_INVALID_INPUT", `子代理模型 ${targetModel}：${issue.message}`, 400);
      }
      targetEffort = configuredEffort;
      effortBasis = "configured";
    } else if (targetModel !== owner.job.model || targetSourceId !== owner.job.sourceConnectionId) {
      // Switching to a distinct configured role/subagent model without an explicit
      // subagentEffort keeps parent effort when supported, otherwise uses that model's
      // calibrated default effort rather than crashing on an unsupported tier.
      if (owner.job.effort && targetSource && !effortProblem(modelObj, targetSource.api, owner.job.effort, { baseUrl: targetSource.baseUrl })) {
        targetEffort = owner.job.effort;
        effortBasis = "inherited_parent";
      } else if (targetSource) {
        try {
          const cap = resolveReasoning(modelObj, targetSource.api, { baseUrl: targetSource.baseUrl });
          targetEffort = cap.defaultEffort || null;
        } catch (_) {
          targetEffort = null;
        }
        effortBasis = "target_model_default";
      }
    }

    const parentMode = ["read-only", "project", "full"].includes(owner.job.executionMode || owner.session.executionMode)
      ? (owner.job.executionMode || owner.session.executionMode)
      : "read-only";
    const requestedMode = !spec.mode || spec.mode === "inherit" ? parentMode : spec.mode;
    if ((MODE_RANK[requestedMode] ?? 99) > (MODE_RANK[parentMode] ?? 0)) {
      throw fault("MANAGED_PERMISSION_ESCALATION", `子代理请求的权限（${requestedMode}）高于父任务当前权限（${parentMode}）`, 409);
    }

    const resolved = {
      engine: owner.job.engine,
      model: targetModel,
      effort: targetEffort,
      sourceConnectionId: targetSourceId,
      sourceConnectionRevision: targetRevision,
      accountConnectionId: owner.job.accountConnectionId || null,
      project: owner.job.project,
      spaceId: owner.session.spaceId || null,
      memberId: owner.session.memberId || null,
      executionMode: requestedMode,
      bindingBasis,
      effortBasis,
    };
    validateSpaceExecution(relay, owner.session, { ...owner.job, ...resolved });
    return resolved;
  }
  function assertDelegation(owner, childBindings = [], options = {}) {
    if (relay.noModelCalls) throw fault("MANAGED_MODEL_CALLS_DISABLED", "当前已禁用模型调用");
    if (owner.session.managedOrigin) throw fault("MANAGED_DEPTH_LIMIT", "受管子任务不能继续创建子代理");
    validateSpaceExecution(relay, owner.session, { ...owner.job, executionMode: "read-only", model: owner.job.model || null, memberId: owner.session.memberId || null });
    const source = relay.modelSources?.get(owner.job.sourceConnectionId);
    if (!source || source.revision !== owner.job.sourceConnectionRevision || !source.models?.some(model => model.id === owner.job.model)) throw fault("MANAGED_BINDING_CHANGED", "父任务的来源版本或模型已改变，不能创建子代理");
    if (childBindings.length) assertSelfQuota(owner, childBindings, options);
    for (const record of Object.values(owner.session.managedInvocations || {})) {
      if (record.recovered && snapshot(owner.session, record).state === "unconfirmed") throw fault("MANAGED_RECOVERY_UNCONFIRMED", "上次受管子任务执行状态待核对；没有自动重建或重放");
    }
  }
  function imageRequest(owner, spec) {
    const ids = spec.inheritCurrentImages === false ? [] : owner.job.imageAttachmentIds || [];
    if (!Array.isArray(ids) || ids.length > 8 || new Set(ids).size !== ids.length || ids.some(id => typeof id !== "string" || !id || id.length > 200 || /[\x00-\x1f]/.test(id))) throw fault("MANAGED_IMAGE_BINDING_INVALID", "父轮次图片附件绑定无效");
    return { sourceOwnerSessionId: owner.session.id, parentTaskId: owner.job.taskId || null, parentTurnId: owner.ctx.turnId,
      parentUserMessageId: owner.job.userMessageId || null, sourceAttachmentIds: ids.slice(), inheritCurrentImages: spec.inheritCurrentImages !== false };
  }
  function copyImages(owner, ref, child) {
    const request = ref.imageRequest;
    if (!request.sourceAttachmentIds.length) return { ids: [], bindings: [] };
    if (typeof relay.copyManagedImageAttachments !== "function" || typeof relay.prepareImageInput !== "function") throw fault("MANAGED_IMAGE_UNAVAILABLE", "受管子代理图片复制或能力核对尚未接通，未派发无图任务");
    const copied = relay.copyManagedImageAttachments({ parentSessionId: owner.session.id, parentTaskId: request.parentTaskId, parentTurnId: request.parentTurnId,
      parentUserMessageId: request.parentUserMessageId, sourceAttachmentIds: request.sourceAttachmentIds.slice(), childSessionId: child.id, clientRequestId: ref.clientRequestId });
    if (!copied || !Array.isArray(copied.ids) || !Array.isArray(copied.bindings) || copied.ids.length !== request.sourceAttachmentIds.length || copied.bindings.length !== copied.ids.length
      || new Set(copied.ids).size !== copied.ids.length) throw fault("MANAGED_IMAGE_BINDING_INVALID", "图片副本归属或数量未确认，未派发子任务");
    const bindings = copied.bindings.map((proof, index) => {
      if (!proof || proof.sourceOwnerSessionId !== owner.session.id || proof.sourceAttachmentId !== request.sourceAttachmentIds[index]
        || proof.targetOwnerSessionId !== child.id || proof.targetAttachmentId !== copied.ids[index] || typeof copied.ids[index] !== "string" || !copied.ids[index]) throw fault("MANAGED_IMAGE_BINDING_INVALID", "图片副本不属于当前父子会话的原附件，未派发子任务");
      return { sourceOwnerSessionId: proof.sourceOwnerSessionId, sourceAttachmentId: proof.sourceAttachmentId, targetOwnerSessionId: proof.targetOwnerSessionId, targetAttachmentId: proof.targetAttachmentId,
        ...(Number.isSafeInteger(proof.bytes) && proof.bytes > 0 ? { bytes: proof.bytes } : {}), ...(/^[a-f0-9]{64}$/.test(proof.sha256 || "") ? { sha256: proof.sha256 } : {}) };
    });
    return { ids: copied.ids.slice(), bindings };
  }
  async function createBatch(owner, specs, kind, signal) {
    const calls = owner.session.managedInvocations || (owner.session.managedInvocations = {});
    const fingerprint = hash([kind, specs]);
    const existing = calls[owner.key];
    if (existing) {
      if (existing.fingerprint !== fingerprint) throw fault("MANAGED_CALL_CONFLICT", "同一工具调用编号已绑定不同的子任务内容");
      return existing;
    }
    assertDelegation(owner);
    const count = Object.values(calls).filter(row => row?.parentTurnId === owner.ctx.turnId).reduce((sum, row) => sum + (row.children?.length || 0), 0);
    if (count + specs.length > MAX_CHILDREN) throw fault("MANAGED_CHILD_LIMIT", `每个父轮次最多创建 ${MAX_CHILDREN} 个受管子代理`);
    const frozenPerSpec = specs.map(spec => resolveChildBinding(owner, spec));
    assertSelfQuota(owner, frozenPerSpec, { willWait: kind === "delegate" });
    const record = { id: owner.key, parentTurnId: owner.ctx.turnId, toolCallId: owner.ctx.toolCallId, kind, fingerprint,
      state: "creating", createdAt: now(), parentPermissionRevision: owner.session.permissionRevision || 0,
      children: specs.map((spec, index) => ({
        index: count + index,
        title: spec.title,
        ...(spec.role ? { role: spec.role } : {}),
        binding: clone(frozenPerSpec[index]),
        clientRequestId: `managed:${owner.key}:${count + index}`,
        imageRequest: imageRequest(owner, spec),
      })) };
    calls[owner.key] = record; save(owner.session);
    try {
      specs.forEach((spec, index) => {
        const ref = record.children[index];
        const frozen = frozenPerSpec[index];
        const origin = { parentSessionId: owner.session.id, parentTurnId: owner.ctx.turnId, parentNativeId: owner.job.nativeId,
          parentTaskId: owner.job.taskId || null, parentPermissionRevision: record.parentPermissionRevision,
          toolCallId: owner.ctx.toolCallId, invocationId: record.id, index: ref.index, depth: 1,
          ...(spec.role ? { role: spec.role } : {}),
          binding: clone(frozen), imageRequest: clone(ref.imageRequest), imageAttachmentIds: [] };
        const child = relay.createSession({ ...frozen, title: spec.title, parentSessionId: owner.session.id, [MANAGED_ORIGIN]: origin });
        ref.sessionId = child.id; save(owner.session);
      });
      record.state = "dispatching"; save(owner.session);
      for (const [index, spec] of specs.entries()) {
        const ref = record.children[index], child = relay.getSession(ref.sessionId), frozen = frozenPerSpec[index];
        ownerOf(owner.session.id, () => owner.adapter, owner.ctx, signal);
        assertChildBinding(child, frozen);
        const copied = copyImages(owner, ref, child);
        ref.imageBindings = clone(copied.bindings); ref.imageAttachmentIds = copied.ids.slice();
        child.managedOrigin.imageAttachmentIds = copied.ids.slice(); child.managedOrigin.imageBindings = clone(copied.bindings);
        save(child); save(owner.session);
        let input = { ...frozen, sessionId: child.id, text: spec.instruction, clientRequestId: ref.clientRequestId, keepDraft: true, attachments: copied.ids.slice() };
        if (copied.ids.length) input = await relay.prepareImageInput(child.id, input, { signal: signal || owner.adapter.turnAbort?.signal });
        // Image metadata preparation must not outlive the owned parent turn,
        // permission revision, cancellation or exact copied attachment set.
        ownerOf(owner.session.id, () => owner.adapter, owner.ctx, signal);
        if (!input || typeof input !== "object" || Array.isArray(input)) throw fault("MANAGED_IMAGE_BINDING_CHANGED", "图片能力核对未返回可信子任务输入，未派发子任务");
        assertChildBinding(child, input);
        if (copied.ids.length && (!input || JSON.stringify(input.attachments) !== JSON.stringify(copied.ids))) throw fault("MANAGED_IMAGE_BINDING_CHANGED", "图片能力核对改变了可信附件集合，未派发子任务");
        const task = relay.enqueueTask(input);
        ref.taskId = task.id; save(owner.session);
      }
      record.state = "running"; save(owner.session);
    } catch (error) {
      record.state = "partial"; record.error = safeError(error);
      for (const ref of record.children) {
        const existingTask = Object.values(state.tasks || {}).find(task => task?.sessionId === ref.sessionId && task.input?.clientRequestId === ref.clientRequestId);
        if (existingTask) ref.taskId = existingTask.id;
        else ref.error = record.error;
      }
      save(owner.session);
    }
    return record;
  }
  async function waitFor(owner, records, ids, signal) {
    aborted(signal);
    const job = owner.job, waiting = new Set(ids || records.flatMap(record => record.children.map(ref => ref.sessionId).filter(Boolean)));
    // A delegate call also reports partial creation failures without a session ID.
    const selected = ids ? records.map(record => ({ ...record, children: record.children.filter(ref => waiting.has(ref.sessionId)) })) : records;
    const refs = selected.flatMap(record => record.children);
    const blockedTasks = new Set();
    const parentTask = job.taskId && state.tasks[job.taskId] ? state.tasks[job.taskId] : null;
    const hadWaiting = Boolean(job.waitingForChildren && job.waitingForChildren.size > 0);
    job.waitingForChildren ||= new Set(); job.managedWaitCounts ||= new Map();
    for (const id of waiting) { job.managedWaitCounts.set(id, (job.managedWaitCounts.get(id) || 0) + 1); job.waitingForChildren.add(id); }
    if (!hadWaiting && job.waitingForChildren.size > 0) job.waitingEnteredSeq = ++waitEnterSeq;
    for (const record of records) { if (!record.recovered && record.state !== "partial") record.state = "waiting"; }
    if (job.waitingForChildren.size > 0) {
      owner.session.executionState = "waiting_children";
      if (parentTask && parentTask.status === "running") {
        parentTask.executionPhase = "waiting-for-children";
        parentTask.waitingState = "waiting_children";
      }
    }
    let interval, abortListener, settled = false, entered = false;
    const unsubscribers = [], resumeTimers = new Map();
    const parentStopped = () => job.stopRequested || relay.closing || relay.getJob(owner.session.id) !== job;
    const bindingChanged = () => records.some(record => (owner.session.permissionRevision || 0) !== record.parentPermissionRevision);
    const isTransientChildFailure = (ref) => {
      if (!ref?.sessionId || !ref?.binding || (ref.autoResumeCount || 0) >= 2) return false;
      const childSession = state.sessions[ref.sessionId];
      if (!childSession || childSession.busy || childSession.stopState === "unconfirmed") return false;
      const childTask = ref.taskId && state.tasks[ref.taskId];
      if (!childTask || childTask.status !== "failed" || childTask.executionEnded !== true) return false;
      const childMsg = childSession.messages?.find(m => m.id === childTask.responseMessageId || (m.role === "agent" && m.taskId === childTask.id));
      const ei = childMsg?.errorInfo || childTask.errorInfo;
      if (!ei || ei.executionEnded !== true) return false;
      const st = ei.httpStatus;
      return ei.category === "transient" || ei.category === "transport" || ei.abortSource === "response_no_content"
        || (Number.isInteger(st) && (st === 408 || st === 409 || st === 429 || (st >= 500 && st < 600)));
    };
    const getResult = () => {
      const children = selected.flatMap(record => snapshot(owner.session, record).children);
      const anyAutoResuming = refs.some(ref => pendingRetries.has(ref));
      return { owner: { sessionId: owner.session.id, turnId: owner.ctx.turnId }, children,
        complete: !anyAutoResuming && children.every(child => !["queued", "running", "stopping", "preparing"].includes(child.status)),
        state: children.some(child => child.status === "unknown") ? "unconfirmed" : children.every(child => child.status === "completed") ? "completed" : "failed" };
    };
    try {
      save(owner.session);
      entered = true;
      if (parentTask) relay._backendServices?.scheduler?.emitTask?.(parentTask);
      relay._backendServices.scheduler.kick();
      return await new Promise((resolve, reject) => {
        const fail = error => { settled = true; reject(error); };
        const scheduleCheck = () => queueMicrotask(check);
        const check = () => {
          if (settled) return;
          if (signal?.aborted || parentStopped()) return fail(fault("MANAGED_CANCELLED", "父任务已停止或离开当前轮次"));
          try {
            if (bindingChanged()) throw fault("MANAGED_BINDING_CHANGED", "等待期间父任务权限已改变，已取消未完成的子任务");
            for (const ref of refs) {
              if (pendingRetries.has(ref) || !isTransientChildFailure(ref)) continue;
              const delayMs = Number.isSafeInteger(relay.managedSubagentResumeDelayMs) && relay.managedSubagentResumeDelayMs >= 0
                ? relay.managedSubagentResumeDelayMs
                : 1500;
              const timer = setTimeout(() => {
                if (settled || pendingRetries.get(ref) !== timer) return;
                resumeTimers.delete(ref);
                pendingRetries.delete(ref);
                try {
                  if (signal?.aborted || parentStopped() || bindingChanged() || !isTransientChildFailure(ref)) return check();
                  ref.autoResumeCount = (ref.autoResumeCount || 0) + 1;
                  const resumeTask = relay.enqueueTask({
                    ...ref.binding,
                    sessionId: ref.sessionId,
                    text: "上一轮请求因上游网关或网络临时异常中断。请直接衔接当前对话已完成的工具读取与分析进展继续完成原定任务，不要重复读取已完整获取过的文件，完成后输出结构化结论。",
                    clientRequestId: resumeRequestId(ref),
                    keepDraft: true,
                  });
                  ref.taskId = resumeTask.id;
                  unsubscribers.push(relay.subscribeTask(resumeTask.id, scheduleCheck));
                  save(owner.session);
                } catch (error) { return fail(error); }
                queueMicrotask(check);
              }, delayMs);
              resumeTimers.set(ref, timer);
              pendingRetries.set(ref, timer);
            }
            const result = getResult();
            const queuedRefs = refs.filter(ref => state.tasks[ref.taskId]?.status === "queued");
            for (const ref of queuedRefs) if (state.tasks[ref.taskId].queueReason?.unconfirmedSessionId) blockedTasks.add(ref.taskId);
            if (blockedTasks.size) {
              const blocked = state.tasks[blockedTasks.values().next().value];
              throw fault("MANAGED_RESOURCE_UNCONFIRMED", `子任务被结束待核对的会话阻塞：${blocked.queueReason.unconfirmedSessionId}`);
            }
            if (result.children.some(child => child.status === "queued") && !result.children.some(child => ["running", "stopping", "preparing"].includes(child.status))) {
              const queuedBindings = queuedRefs.map(ref => ref.binding || state.sessions[ref.sessionId]?.managedOrigin?.binding || state.sessions[ref.sessionId]);
              assertSelfQuota(owner, queuedBindings, { inWaitFor: true, queuedRefs, blockedTasks });
            }
            if (result.complete) { settled = true; resolve(result); }
          } catch (error) { fail(error); }
        };
        abortListener = check; signal?.addEventListener("abort", check, { once: true });
        for (const ref of refs) if (ref.taskId) unsubscribers.push(relay.subscribeTask(ref.taskId, scheduleCheck));
        interval = setInterval(check, 100); check();
      });
    } finally {
      settled = true;
      clearInterval(interval);
      for (const [ref, timer] of resumeTimers) {
        clearTimeout(timer);
        if (pendingRetries.get(ref) === timer) pendingRetries.delete(ref);
      }
      signal?.removeEventListener("abort", abortListener); for (const unsub of unsubscribers) unsub();
      for (const id of waiting) { const count = (job.managedWaitCounts.get(id) || 1) - 1; if (count > 0) job.managedWaitCounts.set(id, count); else { job.managedWaitCounts.delete(id); job.waitingForChildren.delete(id); } }
      if ((job.waitingForChildren?.size || 0) === 0) {
        delete job.waitingEnteredSeq;
        delete owner.session.executionState;
        if (parentTask && parentTask.status === "running") {
          parentTask.executionPhase = job.stopRequested ? "stop-requested" : "running";
          delete parentTask.waitingState;
        }
      }
      try {
        if (parentStopped() || bindingChanged()) await cancelOwned(owner.session.id, owner.ctx.turnId);
        else {
          if (signal?.aborted) for (const ref of refs) if (!job.waitingForChildren.has(ref.sessionId)) blockedTasks.add(ref.taskId);
          if (blockedTasks.size) await cancelOwned(owner.session.id, owner.ctx.turnId, blockedTasks);
        }
      } finally {
        for (const record of records) {
          if (record.state === "waiting" && !record.children.some(ref => job.waitingForChildren.has(ref.sessionId))) record.state = "running";
          record.state = snapshot(owner.session, record).state;
          record.updatedAt = now();
        }
        if (entered) {
          save(owner.session);
          if (parentTask) relay._backendServices?.scheduler?.emitTask?.(parentTask);
          relay._backendServices.scheduler.kick();
        }
      }
    }
  }
  async function cancelOwned(sessionId, turnId, taskIds) {
    const parent = state.sessions[sessionId]; if (!parent) return;
    const tasks = Object.values(state.tasks || {}).filter(task => {
      if (taskIds && !taskIds.has(task?.id)) return false;
      const origin = state.sessions[task?.sessionId]?.managedOrigin;
      return origin?.parentSessionId === sessionId && (!turnId || origin.parentTurnId === turnId) && ["queued", "running", "stopping", "paused"].includes(task.status);
    });
    // Cancel queued children first so freeing a running child's slot cannot dispatch a queued sibling during teardown.
    const queuedFirst = [
      ...tasks.filter(t => t.status === "queued" || t.status === "paused"),
      ...tasks.filter(t => t.status !== "queued" && t.status !== "paused"),
    ];
    const results = await Promise.allSettled(queuedFirst.map(task => relay.cancelTask(task.id)));
    const failures = results.filter(result => result.status === "rejected").map(result => safeError(result.reason));
    if (failures.length) { parent.managedCancellationError = failures.join("；"); save(parent); }
  }
  function forSession(sessionId, adapterOf) {
    const invoke = (ctx, signal) => ownerOf(sessionId, adapterOf, ctx, signal);
    return {
      allowDelegate: !relay.getSession(sessionId).managedOrigin,
      async readPlan(ctx, params = {}, signal) { object(params, [], "计划读取"); const owner = invoke(ctx, signal); return clone(owner.session.managedPlan || { revision: 0, steps: [], explanation: "" }); },
      async writePlan(ctx, params, signal) {
        object(params, ["steps", "explanation", "expectedRevision"], "计划写入"); const owner = invoke(ctx, signal);
        if (!Array.isArray(params.steps) || params.steps.length > 32) throw fault("MANAGED_INVALID_INPUT", "计划最多32步", 400);
        const steps = params.steps.map((row, index) => { object(row, ["id", "step", "status"], "计划步骤");
          if (!["pending", "in_progress", "completed"].includes(row.status)) throw fault("MANAGED_INVALID_INPUT", "计划步骤状态无效", 400);
          return { id: row.id == null ? `step-${index + 1}` : text(row.id, "步骤编号", 80), step: text(row.step, "步骤说明", 400), status: row.status }; });
        if (new Set(steps.map(row => row.id)).size !== steps.length) throw fault("MANAGED_INVALID_INPUT", "计划编号不能重复", 400);
        if (params.expectedRevision != null && (!Number.isSafeInteger(params.expectedRevision) || params.expectedRevision < 0)) throw fault("MANAGED_INVALID_INPUT", "计划版本无效", 400);
        const explanation = params.explanation == null ? "" : typeof params.explanation === "string" && params.explanation.length <= 2000 && !params.explanation.includes("\0") ? params.explanation : null;
        if (explanation == null) throw fault("MANAGED_INVALID_INPUT", "计划说明无效", 400);
        const calls = owner.session.managedPlanCalls || (owner.session.managedPlanCalls = {}), fingerprint = hash([steps, explanation, params.expectedRevision ?? null]);
        if (calls[owner.key]) { if (calls[owner.key].fingerprint !== fingerprint) throw fault("MANAGED_CALL_CONFLICT", "计划调用编号已绑定不同内容"); return clone(calls[owner.key].plan); }
        const prior = owner.session.managedPlan || { revision: 0 };
        const crossTurnReset = params.expectedRevision === 0 && prior.ownerTurnId && prior.ownerTurnId !== owner.ctx.turnId && steps.length > 0;
        if (params.expectedRevision != null && params.expectedRevision !== prior.revision && !crossTurnReset) throw fault("MANAGED_PLAN_CONFLICT", "计划已更新，请先读取当前版本");
        for (const [key, record] of Object.entries(calls)) if (record.turnId !== owner.ctx.turnId) delete calls[key];
        if (Object.keys(calls).length >= 200) throw fault("MANAGED_PLAN_LIMIT", "本轮计划更新次数已达上限");
        const plan = { steps, revision: prior.revision + 1, explanation, updatedAt: now(), ownerSessionId: sessionId, turnId: owner.ctx.turnId, ownerTurnId: owner.ctx.turnId, ownerTaskId: owner.job.taskId || null };
        owner.session.managedPlan = plan; calls[owner.key] = { turnId: owner.ctx.turnId, fingerprint, plan: clone(plan) }; save(owner.session);
        return clone(plan);
      },
      async spawnAgent(ctx, params, signal) {
        const owner = invoke(ctx, signal), spec = validateSpec(params); const record = await createBatch(owner, [spec], "spawn", signal);
        return snapshot(owner.session, record).children[0];
      },
      async delegateTasks(ctx, params, signal) {
        object(params, ["tasks"], "批量委派"); if (!Array.isArray(params.tasks) || !params.tasks.length || params.tasks.length > MAX_CHILDREN) throw fault("MANAGED_INVALID_INPUT", `批量委派支持 1 至 ${MAX_CHILDREN} 个子任务`, 400);
        const specs = params.tasks.map(validateSpec), owner = invoke(ctx, signal), record = await createBatch(owner, specs, "delegate", signal);
        if (record.recovered) return snapshot(owner.session, record);
        return waitFor(owner, [record], null, signal);
      },
      async waitAgents(ctx, params, signal) {
        object(params, ["sessionIds"], "子任务等待"); if (!Array.isArray(params.sessionIds) || !params.sessionIds.length || params.sessionIds.length > MAX_CHILDREN || new Set(params.sessionIds).size !== params.sessionIds.length) throw fault("MANAGED_INVALID_INPUT", `请选择 1 至 ${MAX_CHILDREN} 个不同子任务`, 400);
        params.sessionIds.forEach(id => text(id, "子会话编号", 200));
        const owner = invoke(ctx, signal), records = Object.values(owner.session.managedInvocations || {}).filter(record => record.parentTurnId === ctx.turnId && record.children.some(ref => params.sessionIds.includes(ref.sessionId)));
        for (const id of params.sessionIds) if (!records.some(record => record.children.some(ref => ref.sessionId === id))) throw fault("MANAGED_OWNER_MISMATCH", "不能等待其他父任务或轮次的子代理");
        return waitFor(owner, records, params.sessionIds, signal);
      },
      async readAgentResult(ctx, params, signal) {
        object(params, ["sessionId", "offset", "limit", "includeTools"], "读取子代理结果");
        const childId = text(params.sessionId, "子会话编号", 200);
        const offset = params.offset == null ? 0 : params.offset;
        const limit = params.limit == null ? INLINE_CHILD_TEXT_LIMIT : params.limit;
        if (!Number.isSafeInteger(offset) || offset < 0) throw fault("MANAGED_INVALID_INPUT", "offset 必须是非负整数", 400);
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 12000) throw fault("MANAGED_INVALID_INPUT", "limit 必须是 1 至 12000 的整数", 400);
        if (params.includeTools !== undefined && typeof params.includeTools !== "boolean") throw fault("MANAGED_INVALID_INPUT", "includeTools 必须是布尔值", 400);
        const owner = invoke(ctx, signal);
        const child = state.sessions[childId];
        if (!child || child.managedOrigin?.parentSessionId !== owner.session.id) {
          throw fault("MANAGED_OWNER_MISMATCH", "只能读取当前父会话拥有的受管子代理记录");
        }
        const message = [...(child.messages || [])].reverse().find(m => m && m.role === "agent");
        const task = message?.taskId ? state.tasks[message.taskId] : Object.values(state.tasks || {}).filter(t => t?.sessionId === child.id).at(-1);
        const rawText = messageResultText(message);
        const slice = rawText.slice(offset, offset + limit);
        const nextOffset = offset + slice.length < rawText.length ? offset + slice.length : null;
        const tools = params.includeTools && Array.isArray(message?.execution?.items)
          ? message.execution.items.slice(-32).map(it => ({
            id: it.id,
            kind: it.kind || it.type || "tool",
            title: String(it.title || it.summary || "").slice(0, 200),
            status: it.status || "done",
          }))
          : undefined;
        return {
          sessionId: child.id,
          title: child.title || null,
          role: child.managedOrigin.role || null,
          status: task?.status || message?.status || "unknown",
          model: message?.confirmedModel || task?.model || child.model || null,
          effort: message?.confirmedEffort || message?.effort || child.effort || null,
          offset,
          limit,
          totalLength: rawText.length,
          nextOffset,
          text: slice,
          ...(tools ? { tools } : {}),
        };
      },
    };
  }
  recover();
  return { forSession, cancelOwned, recover, assertChildBinding };
}
module.exports = { createManagedAgents, MANAGED_ORIGIN };
