"use strict";

const { byQueueRank, steerBlocked } = require("./queue-selection");

// A request body must never be able to turn a manual resume into an automatic
// one. The latter has extra binding, permission and queue checks in tasks.js.
const AUTO_RESUME = Symbol("checked application restart");

function classifyRestartExit(result, protocol) {
  if (!result || typeof result !== "object") return "PROCESS_EXIT_UNVERIFIED";
  const tree = result.processTree;
  const terminal = result.terminalCleanup;
  const treeUnobservedOnly = Boolean(
    tree
    && (tree.coverageIncomplete === true || tree.terminalUnobservedExit === true)
    && !tree.error
    && (!Array.isArray(tree.remaining) || tree.remaining.length === 0)
  );
  const terminalUnobservedOnly = Boolean(
    terminal
    && terminal.coverageIncomplete === true
    && !terminal.error
    && terminal.rootProcessExitConfirmed !== false
    && terminal.observedTargetsReleased !== false
    && (!Array.isArray(terminal.remaining) || terminal.remaining.length === 0)
  );
  const rootExited = result.processExitConfirmed === true
    || result.rootProcessExitConfirmed === true
    || result.exited === true
    || (protocol === "pi-sdk" && result.embedded === true && result.exited === true);
  if (terminal && (
    terminal.error
    || (Array.isArray(terminal.remaining) && terminal.remaining.length > 0)
    || terminal.rootProcessExitConfirmed === false
    || terminal.observedTargetsReleased === false
    || (!terminalUnobservedOnly && (terminal.cleanupVerified === false || terminal.processExitConfirmed !== true))
  )) {
    return "TERMINAL_PROCESS_TREE_UNOBSERVED";
  }
  if (tree && (
    tree.error
    || (Array.isArray(tree.remaining) && tree.remaining.length > 0)
    || (!treeUnobservedOnly && (
      (tree.supported === true && (tree.observedReleased !== true || tree.rootObserved === false))
      || (tree.observedReleased === false && tree.supported !== false)
    ))
  )) {
    return "PROCESS_TREE_UNOBSERVED";
  }
  if (result.exited === false || result.rootProcessExitConfirmed === false || result.error || !rootExited) {
    return "PROCESS_EXIT_UNVERIFIED";
  }
  if (result.cleanupVerified === false
      && !treeUnobservedOnly
      && !terminalUnobservedOnly
      && result.warning !== "PROCESS_TREE_UNOBSERVED"
      && result.warning !== "TERMINAL_PROCESS_TREE_UNOBSERVED") {
    return "PROCESS_EXIT_UNVERIFIED";
  }
  return null;
}

function isPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

async function terminateStalePid(pid, timeoutMs = 1500) {
  if (!isPidAlive(pid)) return true;
  try {
    process.kill(pid);
  } catch (error) {
    if (error?.code === "ESRCH") return true;
  }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 100));
    if (!isPidAlive(pid)) return true;
  }
  return !isPidAlive(pid);
}

function resolveTaskNativeId(task, session, reply) {
  return task?.nativeId
    || reply?.nativeRun?.nativeId
    || reply?.nativeId
    || (task?.input?.engine ? session?.nativeIds?.[task.input.engine] : null)
    || (session?.engine === task?.input?.engine ? session?.nativeId : null)
    || null;
}

function isBlockingUnverifiedRecovery(session, job, task) {
  const prior = session?.unverifiedRestartRecovery;
  if (!prior) return false;
  if (prior.workflowTaskId) return true;
  // A cached active-turn observation must be rechecked against native state before auto-resume.
  if (prior.nativeStatus?.threadHasActiveTurn) return !reconciledPrior(session, job);
  // A stale unverifiedRestartRecovery from an older message must NOT poison a new active task.
  const currentMsgId = job?.agentMsgId || task?.responseMessageId || null;
  if (prior.messageId) {
    if (currentMsgId && prior.messageId !== currentMsgId) return false;
    const idx = Array.isArray(session.messages) ? session.messages.findIndex(m => m && m.id === prior.messageId) : -1;
    if (idx >= 0 && session.messages.slice(idx + 1).some(m => m?.role === "agent" && m.status === "completed")) return false;
  }
  const currentTurnId = job?.turnId || task?.turnId || null;
  if (prior.turnId && currentTurnId && prior.turnId !== currentTurnId) return false;
  return !reconciledPrior(session, job);
}

// A second shutdown can land after the new attempt checked the old turn
// but before a completed reply would normally retire that marker.
function reconciledPrior(session, job) {
  const prior = session.unverifiedRestartRecovery;
  if (!prior || prior.workflowTaskId || !prior.messageId || !job?.ranTurn || !job.taskId ||
      !prior.nativeId || job.nativeResumeTurnInspection?.threadHasActiveTurn ||
      prior.nativeId !== job.nativeId || prior.engine !== job.engine) return false;
  const rec = session.messages.findLast(m => m?.role === "agent" && m.id === job.agentMsgId &&
    m.taskId === job.taskId && m.id !== prior.messageId)?.restartContinuityReconciled;
  const seen = rec?.priorEvidence;
  if (!seen || seen.messageId !== prior.messageId || seen.turnId !== prior.turnId ||
      seen.nativeId !== prior.nativeId || seen.engine !== prior.engine || seen.at !== prior.at ||
      !rec.sameNativeSession || rec.unverifiedPaths?.length || rec.workspaceStatus?.unverifiedPaths?.length) return false;
  // A cached "active" observation can be superseded only by a fresh check of
  // that very turn, never by the mere absence of new workspace changes.
  if (prior.nativeStatus?.threadHasActiveTurn &&
      (!prior.turnId || !rec.nativeTurnVerified || !job.nativeResumeTurnInspection?.priorTurnTerminal)) return false;
  return (rec.nativeTurnVerified === true && (!rec.baselineAvailable || rec.workspaceChecked === true)) ||
    (rec.baselineAvailable === true && rec.workspaceChecked === true);
}

function candidateBlock(task, session, job) {
  if (!session || !task.input) return "RESTART_INPUT_MISSING";
  if (task.workflowId || session.workflowId || session.managedOrigin) return "RESTART_MANAGED_TASK";
  // Cross-engine migrations and native commands have their own acceptance
  // protocols. An in-group handoff is a lane turn checked by prepareGroupResume.
  if (task.handoff || (task.input.command && !unsentProposal(task))) return "RESTART_SPECIAL_TASK";
  if (task.stopRequested || task.status === "stopping" || task.revertedAt || task.resumedBy ||
      job?.stopRequested) return "RESTART_STOP_REQUESTED";
  if (session.stopState || isBlockingUnverifiedRecovery(session, job, task) || task.executionPhase === "unconfirmed" ||
      job?.awaitingConfirmation) return "PROCESS_EXIT_UNVERIFIED";
  if (job?.pendingApprovals?.size) return "RESTART_APPROVAL_REQUIRED";
  if (job?.pendingInteractionRequests?.size || job?.pendingUserInputs?.size ||
      task.executionPhase === "waiting-for-user") return "RESTART_INPUT_REQUIRED";
  if (task.executionPhase === "waiting-for-children" || job?.waitingForChildren?.size ||
      steerBlocked(task) || steerBlocked(session) || (job && !job.taskId)) return "RESTART_REVIEW_REQUIRED";
  return null;
}

function unsentProposal(task) {
  return task.input.command?.type === "team-proposal" && task.commandPlan &&
    ["queued", "paused"].includes(task.status) && !task.startedAt && !task.attemptId;
}

function restartCandidates(relay, reasons) {
  const { sessions, tasks } = relay.store.state;
  const blocked = new Set();
  const entries = [];
  const ordered = Object.values(tasks || {}).filter(task =>
    ["running", "starting", "stopping", "queued"].includes(task?.status));
  ordered.sort((a, b) => Number(a.status === "queued") - Number(b.status === "queued") || byQueueRank(a, b));
  for (const task of ordered) {
    if (blocked.has(task.sessionId)) {
      reasons.set(task.id, "EARLIER_TASK_BLOCKED");
      continue;
    }
    const session = sessions[task.sessionId];
    const job = relay.getJob(task.sessionId);
    const reason = relay.noModelCalls ? "MODEL_CALLS_DISABLED" : candidateBlock(task, session, job);
    if (reason) {
      reasons.set(task.id, reason);
      // Do not let a tail of the same FIFO overtake an unresolved head.
      blocked.add(task.sessionId);
      continue;
    }
    entries.push({ id: task.id, sessionId: task.sessionId, executionMode: task.input.executionMode,
      queued: task.status === "queued" });
  }
  return entries;
}

function eligible(state, entry) {
  const task = state.tasks[entry.id], session = state.sessions[entry.sessionId];
  const unverifiedBlocked = Boolean(
    session?.unverifiedRestartRecovery
    && (session.unverifiedRestartRecovery.workflowTaskId
      || (!entry.fromCrash && isBlockingUnverifiedRecovery(session, null, task)))
  );
  if (!task?.input || !session || task.id !== entry.id || task.sessionId !== entry.sessionId ||
      task.workflowId || task.handoff || (task.input.command && !(entry.queued && unsentProposal(task))) ||
      task.stopRequested || task.revertedAt ||
      session.managedOrigin || session.workflowId || session.stopState || unverifiedBlocked ||
      steerBlocked(task) || steerBlocked(session) || task.input.executionMode !== entry.executionMode ||
      task.bindingSwitchSeq !== (session.bindingSwitchSeq || 0)) return false;
  if (entry.queued) {
    return task.status === "paused" && ["shutdown", "restart"].includes(task.pausedReason) &&
      !task.startedAt && !task.finishedAt && !task.turnId && !task.responseMessageId && !task.attemptId;
  }
  if (!task.startedAt || task.executionEnded !== true) return false;
  const reply = session.messages.find(m => m?.role === "agent" && m.taskId === task.id &&
    (!task.responseMessageId || m.id === task.responseMessageId));
  if (entry.beforeSend) {
    return !entry.confirmedExit && !task.turnId && !reply?.nativeRun && !reply?.turnId &&
      ["interrupted", "failed"].includes(task.status) &&
      (!reply ? task.dispatchRefused === true : reply.executionEnded === true &&
        (reply.deliveryState === "not_delivered"
          || reply.executionEndConfirmation?.by === "runtime_closed"
          || (entry.fromCrash === true && reply.executionEndConfirmation?.by === "restart")));
  }
  const run = reply?.nativeRun;
  const effectiveNativeId = resolveTaskNativeId(task, session, reply);
  if (entry.fromCrash === true) {
    return task.status === "interrupted" &&
      reply?.status === "interrupted" && reply.executionEnded === true &&
      task.dispatchRefused !== true && Boolean(effectiveNativeId) &&
      (!run || (run.nativeId === effectiveNativeId && run.engine === task.input.engine &&
        (!run.attemptId || run.attemptId === reply.id))) &&
      (!reply.nativeId || reply.nativeId === effectiveNativeId) &&
      (!task.turnId || ((!reply.turnId || reply.turnId === task.turnId) && (!run?.turnId || run.turnId === task.turnId)));
  }
  // Controlled restart: require a confirmed process-close receipt, and prevent
  // a missing Codex attempt receipt from falling through to neverReachedEngine.
  const hasNativeAttempt = task.input.engine === "codex"
    ? Boolean(effectiveNativeId && (run || reply?.turnId || task.turnId))
    : Boolean(effectiveNativeId);
  return entry.confirmedExit === true && task.status === "interrupted" &&
    reply?.status === "interrupted" && reply.executionEnded === true &&
    reply.executionEndConfirmation?.by === "runtime_closed" &&
    task.dispatchRefused !== true && hasNativeAttempt &&
    (!run || (run.nativeId === effectiveNativeId && run.engine === task.input.engine &&
      (!run.attemptId || run.attemptId === reply.id))) &&
    (!reply.nativeId || reply.nativeId === effectiveNativeId) &&
    (!task.turnId || ((!reply.turnId || reply.turnId === task.turnId) && (!run?.turnId || run.turnId === task.turnId)));
}

function attachRestartRecovery(relay) {
  const state = relay.store.state;
  // Capture only the intent read by this owner. Retry-save in the outgoing
  // process must not start its own replacement tasks.
  const incoming = state.restartRecovery;
  const incomingSessions = new Set(incoming?.entries.map(entry => entry.sessionId) || []);
  const rawBootRecover = Array.isArray(state._bootAutoRecover) ? state._bootAutoRecover.slice() : [];
  if (Object.prototype.hasOwnProperty.call(state, "_bootAutoRecover")) delete state._bootAutoRecover;
  const bootRecover = rawBootRecover.filter(entry => entry && !incomingSessions.has(entry.sessionId));
  let bootRecoverConsumed = false;
  const held = new Set(incoming?.entries.map(entry => entry.sessionId));
  const carried = new Set();
  // Never attach transient rejection reasons to live work if restart is cancelled.
  const reasons = new Map();
  let fallbackReason = "RESTART_INTENT_MISSING";
  relay.declineTaskRestart = (reason) => { fallbackReason = reason; };
  let recovering = false;
  relay.restartRecoveryReady = Promise.resolve();
  relay.stageTaskRestart = ({ hostExit = false } = {}) => {
    const prior = state.restartRecovery;
    if ((prior && (!hostExit || prior !== incoming)) || relay.closing) {
      throw Object.assign(new Error("上一次重启操作尚未结束"), { statusCode: 409, code: "RESTART_PENDING" });
    }
    reasons.clear();
    fallbackReason = "RESTART_NOT_STAGED";
    let entries = restartCandidates(relay, reasons);
    if (prior) {
      // A second host exit can interrupt image preflight while another lane
      // is already executing a child. Never redispatch the consumed parent.
      const live = new Map(entries.map(entry => [entry.id, entry]));
      const ordered = [], blocked = new Set();
      for (const entry of prior.entries) {
        if (!held.has(entry.sessionId)) continue;
        const task = state.tasks[entry.id];
        const child = task?.resumedBy && state.tasks[task.resumedBy];
        if (task?.status === "completed" || child?.status === "completed") continue;
        if (blocked.has(entry.sessionId)) {
          if (task && !task.resumedBy) task.restartBlockedReason ||= "EARLIER_TASK_BLOCKED";
          continue;
        }
        if (task?.resumedBy) {
          if (child?.resumedFrom === entry.id && child.sessionId === entry.sessionId && live.has(child.id)) {
            ordered.push(live.get(child.id));
            live.delete(child.id);
          } else blocked.add(entry.sessionId);
        } else if (task && !task.restartBlockedReason && eligible(state, entry)) {
          carried.add(entry);
          ordered.push(entry);
        } else {
          if (task) task.restartBlockedReason ||= entry.exitBlock || "RESTART_REVIEW_REQUIRED";
          blocked.add(entry.sessionId);
        }
      }
      for (const entry of live.values()) {
        if (blocked.has(entry.sessionId)) reasons.set(entry.id, "EARLIER_TASK_BLOCKED");
        else ordered.push(entry);
      }
      entries = ordered;
    }
    if (!entries.length && !prior) return [];
    state.restartRecovery = { version: 1, entries };
    try { relay.saveNow(); }
    catch (error) {
      if (prior) state.restartRecovery = prior;
      else delete state.restartRecovery;
      reasons.clear();
      fallbackReason = "RESTART_STAGE_FAILED";
      throw error;
    }
    return entries.map(entry => entry.id);
  };
  relay.cancelTaskRestart = () => {
    reasons.clear();
    fallbackReason = "RESTART_INTENT_MISSING";
    if (!state.restartRecovery || state.restartRecovery === incoming) return;
    delete state.restartRecovery;
    relay.saveNow();
    relay.wakeTaskScheduler();
  };
  const outgoing = () => state.restartRecovery && state.restartRecovery !== incoming ? state.restartRecovery : null;
  relay.taskRestartHolds = sessionId => Boolean(outgoing()) || held.has(sessionId);
  function recheck(plan) {
    // A head can settle while the host awaits other services. Only a success
    // or cancellation may disappear from the staged FIFO without blocking it.
    const current = new Map(restartCandidates(relay, reasons).map(entry => [entry.id, entry]));
    const blocked = new Set();
    plan.entries = plan.entries.filter(entry => {
      const task = state.tasks[entry.id];
      if (["completed", "cancelled"].includes(task?.status)) return false;
      if (blocked.has(entry.sessionId)) {
        reasons.set(entry.id, "EARLIER_TASK_BLOCKED");
        return false;
      }
      if (carried.has(entry) || current.get(entry.id)?.queued === entry.queued ||
          (entry.beforeSend && task && !relay.getJob(entry.sessionId) && !task.stopRequested)) return true;
      blocked.add(entry.sessionId);
      if (reasons.get(entry.id) === fallbackReason) reasons.set(entry.id, "RESTART_REVIEW_REQUIRED");
      return false;
    });
  }
  relay.filterTaskRestartOnClose = preparations => {
    const plan = outgoing();
    for (const task of Object.values(state.tasks)) {
      if (["running", "starting", "stopping", "queued"].includes(task?.status) && !reasons.has(task.id)) {
        reasons.set(task.id, task.stopRequested ? "RESTART_STOP_REQUESTED" : fallbackReason);
      }
    }
    if (!plan) return;
    recheck(plan);
    for (const entry of plan.entries) {
      const job = relay.getJob(entry.sessionId);
      const pending = preparations.get(entry.sessionId);
      if (entry.queued || carried.has(entry)) continue;
      if (pending?.taskId === entry.id && !pending.stopRequested && !job) {
        // relay.closing fences both admission points before a job can be created.
        const task = state.tasks[entry.id];
        task.dispatchRefused = true;
        task.executionEnded = true;
        task.status = "interrupted";
        task.finishedAt = relay.now();
        task.error = "服务重启，原请求尚未发送";
        entry.beforeSend = true;
      } else if (job?.taskId === entry.id && !job.ranTurn) entry.beforeSend = true;
    }
  };
  relay.recheckRestartJobs = () => {
    const plan = outgoing();
    if (!plan) return;
    recheck(plan);
  };
  relay.recordRestartExit = (job, result) => {
    const entry = outgoing()?.entries.find(row => row.id === job.taskId && row.sessionId === job.sessionId);
    if (!entry || entry.queued || entry.beforeSend) return false;
    const block = classifyRestartExit(result, job.protocol);
    if (block) entry.exitBlock = block;
    else delete entry.exitBlock;
    entry.confirmedExit = !block;
    const session = state.sessions[entry.sessionId];
    if (entry.confirmedExit && session?.unverifiedRestartRecovery && !session.unverifiedRestartRecovery.workflowTaskId) {
      const prior = session.unverifiedRestartRecovery;
      if (!prior.nativeStatus?.threadHasActiveTurn || reconciledPrior(session, job)) {
        delete session.unverifiedRestartRecovery;
      }
    }
    return entry.confirmedExit;
  };
  relay.commitTaskRestart = () => {
    const plan = outgoing();
    const staged = new Set(state.restartRecovery?.entries.map(entry => entry.id));
    for (const [id, reason] of reasons) {
      const task = state.tasks[id];
      if (!task || task.resumedBy || staged.has(task.id) || task.restartBlockedReason) continue;
      if (!["completed", "cancelled"].includes(task.status)) task.restartBlockedReason = reason;
    }
    if (plan) plan.committed = true;
  };

  const ready = () => !relay.closing && relay.persistenceHealth().writable
    && (incoming ? state.restartRecovery === incoming : !state.restartRecovery);
  const hasPendingRecovery = () => Boolean(
    (incoming && state.restartRecovery === incoming)
    || (bootRecover.length && !bootRecoverConsumed)
  );
  async function recoverSession(entries) {
    let blocked = false;
    const skip = (entry, reason) => {
      blocked = true;
      const task = state.tasks[entry.id];
      if (task && !task.resumedBy && task.status !== "completed") task.restartBlockedReason = reason;
    };
    for (const entry of entries) {
      if (!ready()) return;
      if (relay.noModelCalls) { skip(entry, "MODEL_CALLS_DISABLED"); continue; }
      const task = state.tasks[entry.id];
      if (task?.status === "completed") continue;
      if (task?.resumedBy) {
        if (state.tasks[task.resumedBy]?.status !== "completed") blocked = true;
        continue;
      }
      if (entry.fromCrash && task && ["PROCESS_EXIT_UNVERIFIED", "RESTART_INTENT_MISSING", "RESTART_NOT_COMMITTED"].includes(task.restartBlockedReason)) {
        delete task.restartBlockedReason;
      }
      if (task?.restartBlockedReason) { blocked = true; continue; }
      if (blocked) { skip(entry, "EARLIER_TASK_BLOCKED"); continue; }
      try {
        const session = state.sessions[entry.sessionId];
        if (entry.fromCrash) {
          if (Number.isSafeInteger(entry.pid) && entry.pid > 0) {
            const terminated = await terminateStalePid(entry.pid, 1500);
            if (!ready()) return;
            if (!terminated) {
              skip(entry, "PROCESS_EXIT_UNVERIFIED");
              continue;
            }
          }
          if (session?.unverifiedRestartRecovery && !session.unverifiedRestartRecovery.workflowTaskId) {
            if (!session._crashResumePriorEvidence) {
              Object.defineProperty(session, "_crashResumePriorEvidence", {
                value: { ...session.unverifiedRestartRecovery },
                enumerable: false,
                writable: true,
                configurable: true,
              });
            }
            delete session.unverifiedRestartRecovery;
          }
          if (task && session && !entry.queued && task.startedAt) {
            const reply = session.messages.find(m => m?.role === "agent" && m.taskId === task.id
              && (!task.responseMessageId || m.id === task.responseMessageId));
            if (reply && !task.responseMessageId) task.responseMessageId = reply.id;
            const resolvedNativeId = resolveTaskNativeId(task, session, reply);
            if (resolvedNativeId && !task.nativeId) task.nativeId = resolvedNativeId;
            if ((!reply && !task.turnId) || (reply && !reply.nativeRun && !reply.turnId && !task.turnId)) {
              entry.beforeSend = true;
              if (!reply) task.dispatchRefused = true;
            }
          }
        }
        if (!eligible(state, entry)) {
          skip(entry, entry.exitBlock || (task?.input?.executionMode !== entry.executionMode
            ? "RESTART_PERMISSION_CHANGED" : task?.bindingSwitchSeq !== (state.sessions[entry.sessionId]?.bindingSwitchSeq || 0)
              ? "NATIVE_BINDING_CHANGED" : "RESTART_REVIEW_REQUIRED"));
          continue;
        }
        if (task && session && !entry.queued && !entry.beforeSend && !task.nativeId) {
          const reply = session.messages.find(m => m?.role === "agent" && m.taskId === task.id
            && (!task.responseMessageId || m.id === task.responseMessageId));
          const resolvedNativeId = resolveTaskNativeId(task, session, reply);
          if (resolvedNativeId) task.nativeId = resolvedNativeId;
        }
        let body = { clientRequestId: "mh-resume:" + task.id };
        if (task.input.attachments?.length) {
          body = await relay.prepareResumeImageInput(task.id, body, { signal: AbortSignal.timeout(45000) });
          if (!ready()) return;
          if (!eligible(state, entry)) { skip(entry, "RESTART_REVIEW_REQUIRED"); continue; }
        }
        relay.resumeTask(task.id, { ...body, [AUTO_RESUME]: true });
      } catch (error) {
        if (!ready()) return;
        const code = ["NATIVE_BINDING_CHANGED", "MODEL_TOOL_BINDING_CHANGED", "TASK_QUEUE_TIMEOUT",
          "RESTART_GROUP_CHANGED", "RESTART_PERMISSION_CHANGED", "TEAM_SPACE_DELETED"].includes(error?.code)
          ? error.code : "RESTART_RESUME_FAILED";
        skip(entry, code);
        relay.emitGlobal("scheduler-error", { taskId: entry.id, code });
      }
    }
    if (ready()) {
      held.delete(entries[0].sessionId);
      relay.wakeTaskScheduler();
    }
  }
  async function recover() {
    // Finish one FIFO before dispatching its head. Image probes in that FIFO
    // must not hold text-only work in other conversations behind them.
    const allEntries = [
      ...(incoming && state.restartRecovery === incoming ? incoming.entries : []),
      ...(!bootRecoverConsumed ? bootRecover : []),
    ];
    if (!allEntries.length) return;
    const sessions = new Map();
    for (const entry of allEntries) {
      if (!sessions.has(entry.sessionId)) sessions.set(entry.sessionId, []);
      sessions.get(entry.sessionId).push(entry);
    }
    const hasFiles = items => items.some(entry => state.tasks[entry.id]?.input?.attachments?.length);
    const work = [...sessions.values()].sort((a, b) => Number(hasFiles(a)) - Number(hasFiles(b))).values();
    async function drain() {
      for (const entries of work) {
        if (!ready()) return;
        await recoverSession(entries);
      }
    }
    await Promise.all([drain(), drain()]);
    if (!ready()) return;
    bootRecoverConsumed = true;
    bootRecover.length = 0;
    if (incoming) delete state.restartRecovery;
    try { relay.saveNow(); }
    catch (error) {
      if (incoming) state.restartRecovery = incoming;
      throw error;
    }
  }
  relay.startTaskRecovery = () => {
    if (!hasPendingRecovery() || recovering || !ready()) return;
    if (!bootRecoverConsumed) {
      for (const entry of bootRecover) held.add(entry.sessionId);
    }
    recovering = true;
    // All launchers synchronously publish the instance after writer activation.
    // A failed listener/instance-file publish discards the writer before this runs.
    relay.restartRecoveryReady = new Promise(resolve => setImmediate(resolve)).then(recover)
      .catch(error => relay.emitGlobal("scheduler-error", { code: error.code || "RESTART_RESUME_FAILED" }))
      .finally(() => { recovering = false; });
  };
}

module.exports = { attachRestartRecovery, AUTO_RESUME, classifyRestartExit };
