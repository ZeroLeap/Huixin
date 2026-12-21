"use strict";

function idleRuntimePolicy(settings = {}) {
  const { SETTINGS_DEFAULTS } = require("./store");
  return {
    idleRuntimeTtlMs: Number.isFinite(settings.idleRuntimeTtlMs) ? Math.max(0, settings.idleRuntimeTtlMs) : SETTINGS_DEFAULTS.idleRuntimeTtlMs,
    maxIdleRuntimes: Number.isInteger(settings.maxIdleRuntimes) ? Math.max(0, settings.maxIdleRuntimes) : SETTINGS_DEFAULTS.maxIdleRuntimes,
  };
}

function attachRuntimeResources(relay, options) {
  const opts = options || {};
  const warnings = [];
  relay.recordRuntimeWarning = (sessionId, code) => {
    const previous = warnings.findIndex((entry) => entry.sessionId === sessionId && entry.code === code);
    if (previous >= 0) warnings.splice(previous, 1);
    warnings.push({ sessionId, code, at: relay.now() });
    if (warnings.length > 100) warnings.splice(0, warnings.length - 100);
    relay.emitGlobal("runtime_warning", { sessionId, code });
  };
  const now = () => new Date(relay.now()).getTime();
  const policy = () => idleRuntimePolicy(relay.store.state.settings || {});
  relay.runtimeStatus = () => {
    const runtimes = [...relay.runtimes.values()].map((runtime) => {
      const job = relay.getJob(runtime.sessionId);
      const session = relay.store?.state?.sessions?.[runtime.sessionId] || null;
      const pending = job && ((job.pendingApprovals && job.pendingApprovals.size) || (job.pendingUserInputs && job.pendingUserInputs.size) || (job.pendingInteractionRequests && job.pendingInteractionRequests.size));
      const waitingChildren = Boolean(job && !pending && session?.stopState !== "unconfirmed" && !job.stopRequested && !job.awaitingConfirmation && job.waitingForChildren instanceof Set && job.waitingForChildren.size > 0);
      const adapter = runtime.adapter || {};
      const child = adapter.child || adapter.process || adapter.client && (adapter.client.proc || adapter.client.child || adapter.client.process);
      return {
        sessionId: runtime.sessionId,
        engine: runtime.engine,
        nativeId: runtime.nativeId,
        generation: runtime.generation,
        state: runtime.releaseError ? "release_failed" : job ? (pending ? "waiting_user" : waitingChildren ? "waiting_children" : "running") : "idle",
        slotYielded: waitingChildren,
        lastUsedAt: runtime.lastUsedAt || null,
        sourceConnectionId: runtime.sourceConnectionId || null,
        sourceExecutionTopology: runtime.sourceExecutionTopology || null,
        upstreamResources: runtime.sourceConnectionId ? "not_observed" : null,
        internalRequestsObservability: runtime.engine === "pi" ? "host_observed" : "not_observed",
        inFlightModelRequests: runtime.engine === "pi" ? (Number.isInteger(adapter.inFlightRequests) ? adapter.inFlightRequests : 0) : null,
        ownedPids: child && Number.isInteger(child.pid) && child.pid > 0 && child.pid !== process.pid ? [child.pid] : [],
        hostPid: process.pid,
        isolation: runtime.engine === "pi" ? "in_process" : "native_process",
        error: runtime.releaseError || null,
      };
    });
    const mem = process.memoryUsage();
    const schedulerSnap = relay._backendServices?.scheduler?.concurrencySnapshot?.() || null;
    const piObservedRequests = runtimes.reduce((sum, r) => sum + (Number.isInteger(r.inFlightModelRequests) ? r.inFlightModelRequests : 0), 0);
    const hasNativeRunning = runtimes.some(r => r.engine !== "pi" && (r.state === "running" || r.state === "waiting_user"));
    return {
      policy: policy(),
      warnings: warnings.map((entry) => ({ ...entry })),
      runtimes,
      concurrency: {
        ...(schedulerSnap || {}),
        inFlightModelRequests: {
          piObserved: piObservedRequests,
          nativeInternalRequests: hasNativeRunning ? "not_observed_constrained_by_public_cli_config" : "idle",
        },
        residentMemoryAndProcesses: {
          totalRuntimes: runtimes.length,
          inProcessRuntimes: runtimes.filter(r => r.isolation === "in_process").length,
          nativeProcessRuntimes: runtimes.filter(r => r.isolation === "native_process").length,
          waitingChildrenResidentCount: runtimes.filter(r => r.state === "waiting_children").length,
          ownedChildPids: runtimes.flatMap(r => r.ownedPids),
          hostRssBytes: mem.rss,
          hostHeapUsedBytes: mem.heapUsed,
        },
      },
    };
  };
  const releasingSessions = new Map();
  relay.releaseIdleRuntime = async (sessionId) => {
    if (relay.getJob(sessionId) || relay.isSessionPreparing?.(sessionId)) {
      const err = new Error("任务正在执行或等待审批，不能释放运行环境"); err.statusCode = 409; throw err;
    }
    if (releasingSessions.has(sessionId)) return releasingSessions.get(sessionId);
    const closing = (async () => {
      const result = await relay._closeRuntime(sessionId);
      return { sessionId, released: true, ...result };
    })().finally(() => {
      if (releasingSessions.get(sessionId) === closing) releasingSessions.delete(sessionId);
    });
    releasingSessions.set(sessionId, closing);
    return closing;
  };
  let reaping = null;
  relay.reapIdleRuntimes = () => {
    if (reaping) return reaping;
    reaping = (async () => {
      const { idleRuntimeTtlMs, maxIdleRuntimes } = policy();
      // Standbys only get spare capacity. Trim them first without holding
      // up cleanup of real conversations or counting them as user sessions.
      const trimStandby = relay.trimStandbyRuntimes?.();
      const idle = [...relay.runtimes.values()]
        .filter((r) => !relay.getJob(r.sessionId) && !relay.isSessionPreparing?.(r.sessionId) && !releasingSessions.has(r.sessionId))
        .sort((a, b) => (a.lastUsedAt || 0) - (b.lastUsedAt || 0));
      let left = idle.length;
      const toRelease = [];
      for (const runtime of idle) {
        if (relay.getJob(runtime.sessionId) || relay.isSessionPreparing?.(runtime.sessionId)) continue;
        if (now() - (runtime.lastUsedAt || 0) >= idleRuntimeTtlMs || left > maxIdleRuntimes) {
          left--;
          toRelease.push(runtime);
        }
      }
      await Promise.allSettled([trimStandby, ...toRelease.map(async (runtime) => {
        if (relay.getJob(runtime.sessionId) || relay.isSessionPreparing?.(runtime.sessionId)) return;
        try { await relay.releaseIdleRuntime(runtime.sessionId); }
        catch (err) {
          runtime.releaseError = "运行环境释放失败";
          relay.emitGlobal("runtime_error", { sessionId: runtime.sessionId, code: err.code || "RUNTIME_RELEASE_FAILED" });
        }
      })]);
    })().finally(() => { reaping = null; });
    return reaping;
  };
  const timer = setInterval(() => { if (!relay.closing) void relay.reapIdleRuntimes(); }, opts.runtimeSweepMs || 1000);
  if (timer.unref) timer.unref();
  relay.closeRuntimeResources = async () => {
    clearInterval(timer);
    if (reaping) await reaping;
    if (releasingSessions.size) await Promise.allSettled([...releasingSessions.values()]);
  };
}

module.exports = { attachRuntimeResources, idleRuntimePolicy };
