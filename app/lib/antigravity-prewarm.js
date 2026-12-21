"use strict";

const path = require("node:path");
const os = require("node:os");
const { createHash } = require("node:crypto");
const { idleRuntimePolicy } = require("./runtime-resources");

const DEFAULT_PREWARM_TTL_MS = 300_000;
const MIN_FREE_BYTES = 1024 ** 3;
const RECENT_REQUEST_MS = 60_000;
const ANTIGRAVITY_INIT_TIMEOUT_MS = 30_000;
const ANTIGRAVITY_RPC_TIMEOUT_MS = 90_000;

function normPath(value) {
  if (typeof value !== "string" || !value.trim()) return "";
  const resolved = path.resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function standbyKey({ cwd, executionMode, antigravityStorageRoot, nativeBindingHash, proxyFingerprint }) {
  // This key is echoed by /api/runtimes/prewarm. Keep private storage paths
  // and per-connection details out of that response.
  return createHash("sha256").update(JSON.stringify([
    normPath(cwd),
    executionMode || "full",
    normPath(antigravityStorageRoot || ""),
    nativeBindingHash || "",
    proxyFingerprint || "",
  ])).digest("hex");
}

function isAdapterHealthy(adapter) {
  if (!adapter) return false;
  if (adapter.client && (adapter.client.closed || adapter.client.transportError)) return false;
  return true;
}

function attachAntigravityPrewarm(relay, options = {}) {
  // Only unclaimed, conversation-free processes belong to the standby pool.
  // Map insertion order is LRU. A closing process counts until it exits.
  const pool = new Map();
  const refills = new Map();
  let generation = 0;
  let closingAll = null;
  const maxStandbys = Number.isInteger(options.antigravityPrewarmLimit)
    ? Math.max(0, Math.min(3, options.antigravityPrewarmLimit)) : 2;
  const policy = () => idleRuntimePolicy(relay.store?.state?.settings || {});
  const ttlMs = () => {
    const { idleRuntimeTtlMs, maxIdleRuntimes } = policy();
    if (!maxStandbys || !maxIdleRuntimes) return 0;
    return Math.min(idleRuntimeTtlMs, Number.isFinite(options.maxTtlMs) ? options.maxTtlMs : DEFAULT_PREWARM_TTL_MS);
  };

  function capacity(reserving = false) {
    if (relay.closing || relay.noModelCalls || ttlMs() <= 0) return 0;
    // Do not displace a bound session, even when that session is busy.
    let spare = policy().maxIdleRuntimes - (relay.runtimes?.size || 0);
    // A submitted turn may still be about to claim an existing entry. Keep
    // that entry claimable, but never reserve another process in its slot.
    if (reserving && relay.jobs) {
      for (const id of relay.jobs.keys()) if (!relay.runtimes?.has(id)) spare--;
    }
    if (spare <= 0 || (options.prewarmFreeMemory || os.freemem)() < MIN_FREE_BYTES) return 0;
    return Math.min(maxStandbys, spare);
  }

  function clearEntryTimer(entry) {
    if (entry && entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
  }

  function closeEntry(entry) {
    if (!entry || entry.claimed || pool.get(entry.key) !== entry) return Promise.resolve(true);
    if (entry.closing) return entry.closing;
    entry.closed = true;
    entry.invalidated = true;
    clearEntryTimer(entry);
    entry.closing = entry.adapterCreatedPromise.then(async adapter => {
      if (adapter && typeof adapter.close === "function") {
        const result = typeof relay._closeAdapter === "function" ? await relay._closeAdapter(adapter) : await adapter.close();
        if (result?.cleanupVerified === false) relay.recordRuntimeWarning?.(null, result.warning || "ANTIGRAVITY_PREWARM_CLEANUP_UNVERIFIED");
      }
      if (pool.get(entry.key) === entry) pool.delete(entry.key);
      return true;
    }).catch(() => {
      // Retain the handle and budget slot until an explicit cleanup retries.
      entry.state = "release_failed";
      relay.recordRuntimeWarning?.(null, "ANTIGRAVITY_PREWARM_RELEASE_FAILED");
      return false;
    }).finally(() => { entry.closing = null; });
    return entry.closing;
  }

  function scheduleExpiry(entry) {
    clearEntryTimer(entry);
    const ms = ttlMs();
    if (ms <= 0) {
      void closeEntry(entry);
      return;
    }
    entry.timer = setTimeout(() => {
      entry.timer = null;
      if (pool.get(entry.key) === entry && !entry.claimed) void closeEntry(entry);
    }, ms);
    if (typeof entry.timer.unref === "function") entry.timer.unref();
  }

  function touch(entry, session) {
    entry.touchedAt = Date.now();
    pool.delete(entry.key);
    pool.set(entry.key, entry);
    if (session && session.engine === "antigravity" && session.executionMode === "full" && !session.managedOrigin
        && normPath(session.project) === normPath(entry.cwd)) {
      entry.requests.delete(session.id);
      entry.requests.set(session.id, entry.touchedAt);
      if (entry.requests.size > 3) entry.requests.delete(entry.requests.keys().next().value);
    }
    scheduleExpiry(entry);
  }

  // A plain hit never launches a replacement. Refill only if a different
  // conversation recently requested the identical directory and binding.
  function scheduleRefill(entry, owner) {
    if (!owner || options.antigravityPrewarmRefill === false || !entry.requests.size) return;
    entry.requests.delete(owner);
    const request = [...entry.requests].at(-1);
    if (!request) return;
    const [sessionId, requestedAt] = request;
    const key = entry.key;
    clearTimeout(refills.get(key));
    refills.delete(key);
    if (refills.size >= maxStandbys) return;
    const timer = setTimeout(() => {
      refills.delete(key);
      const session = relay.store?.state?.sessions?.[sessionId];
      const active = relay.runtimes?.get(owner);
      if (!active || active.engine !== "antigravity" || active.releasing || active.releaseError
          || active.initializing || active.configurationInvalidated || !isAdapterHealthy(active.adapter)
          || Date.now() - requestedAt >= Math.min(RECENT_REQUEST_MS, ttlMs()) || pool.size >= capacity(true)
          || !session || session.trashedAt || session.archived || session.managedOrigin
          || session.engine !== "antigravity" || session.executionMode !== "full" || relay.isSessionPreparing?.(sessionId)) return;
      void prewarm({ sessionId, executionMode: "full" }, key)
        .catch(() => relay.recordRuntimeWarning?.(sessionId, "ANTIGRAVITY_PREWARM_FAILED"));
    }, options.prewarmRefillDelayMs ?? 3000);
    timer.unref?.();
    refills.set(key, timer);
  }

  relay.prewarmRuntime = params => prewarm(params);
  async function prewarm(params = {}, refillKey = null, retried = false) {
    const started = generation;
    const engine = String(params.engine || "antigravity").trim();
    if (engine !== "antigravity") return { status: "unsupported", engine };
    if (closingAll || relay.closing || relay.noModelCalls || relay.antigravityAccounts?.isCliChanging?.()) return { status: "skipped", reason: "inactive" };
    if (relay.cliIsUpdating?.("antigravity")) return { status: "skipped", reason: "updating" };
    if (ttlMs() <= 0) return { status: "skipped", reason: "idle_disabled" };

    const session = params.sessionId ? relay.store?.state?.sessions?.[params.sessionId] || null : null;
    if (params.sessionId && (!session || session.managedOrigin || session.trashedAt)) return { status: "skipped", reason: "inactive" };
    const cwd = (typeof params.cwd === "string" && params.cwd.trim()) || session?.project || null;
    if (!cwd || !path.isAbsolute(cwd)) return { status: "skipped", reason: "no_cwd" };

    const executionMode = params.executionMode || "full";
    if (executionMode !== "full") return { status: "skipped", reason: "execution_mode" };

    // Skip if this session (or its Antigravity lane) already has a warm or running runtime.
    function foregroundStatus() {
      if (!session) return null;
      const candidateIds = [session.id];
      if (session.groupLanes && typeof session.groupLanes === "object") {
        for (const laneId of Object.values(session.groupLanes)) {
          if (typeof laneId === "string" && laneId) candidateIds.push(laneId);
        }
      }
      for (const sid of candidateIds) {
        const rt = relay.runtimes?.get(sid);
        if (rt && !rt.initializing && !rt.releasing && !rt.releaseError && !rt.configurationInvalidated && rt.engine === "antigravity" && isAdapterHealthy(rt.adapter)) {
          return { status: "already_warm", sessionId: sid };
        }
        const job = relay.getJob?.(sid);
        if (job && job.engine === "antigravity") {
          return { status: "already_running", sessionId: sid };
        }
      }
      return null;
    }
    const active = foregroundStatus();
    if (active) return active;

    let nativeBindingHash = null;
    try {
      nativeBindingHash = relay.assertNativeExecutionBinding("antigravity");
    } catch (_) {
      return { status: "skipped", reason: "unavailable" };
    }

    let antigravityStorageRoot = null;
    if (params.antigravityStorageRoot && path.isAbsolute(params.antigravityStorageRoot)) {
      antigravityStorageRoot = path.resolve(params.antigravityStorageRoot);
    } else if (session && typeof relay.resolveAntigravityStorageRoot === "function") {
      try { antigravityStorageRoot = await relay.resolveAntigravityStorageRoot(session); } catch (_) { antigravityStorageRoot = null; }
    }

    const proxyFingerprint = typeof relay._resolveProxyFingerprint === "function"
      ? await Promise.resolve(relay._resolveProxyFingerprint()).catch(() => null)
      : null;

    // Native storage and proxy lookup may yield to a real submission. Check
    // again immediately before reserving a process, including newly added lanes.
    if (started !== generation || relay.closing || relay.noModelCalls || relay.antigravityAccounts?.isCliChanging?.()
        || (session && (relay.store.state.sessions[session.id] !== session || session.managedOrigin || session.trashedAt))
        || (refillKey && (session.engine !== "antigravity" || session.executionMode !== "full" || session.archived
          || normPath(session.project) !== normPath(cwd)))) {
      return { status: "skipped", reason: "inactive" };
    }
    if (ttlMs() <= 0) return { status: "skipped", reason: "idle_disabled" };
    if (relay.cliIsUpdating?.("antigravity")) return { status: "skipped", reason: "updating" };
    const foreground = foregroundStatus();
    if (foreground) return foreground;
    try {
      relay.assertNativeExecutionBinding("antigravity", nativeBindingHash);
    } catch (_) {
      return { status: "skipped", reason: "unavailable" };
    }

    const key = standbyKey({ cwd, executionMode, antigravityStorageRoot, nativeBindingHash, proxyFingerprint });
    if (refillKey && refillKey !== key) return { status: "skipped", reason: "changed" };
    const limit = capacity(true);
    if (!limit) return { status: "skipped", reason: "capacity" };
    const current = pool.get(key);
    if (current && !current.closed && (current.state === "warming" || (current.state === "ready" && isAdapterHealthy(current.adapter)))) {
      touch(current, session);
      return { status: current.state, key };
    }
    if (current || pool.size >= limit) {
      // Never overlap a replacement with a closing process. Only foreground
      // demand can evict an older entry, and recheck all inputs after the wait.
      const oldest = current || pool.values().next().value;
      if (refillKey || retried || !await closeEntry(oldest) || started !== generation) {
        return { status: "skipped", reason: "capacity" };
      }
      return prewarm(params, null, true);
    }

    let resolveAdapterCreated;
    let resolveInitialized;
    const entry = {
      engine: "antigravity",
      key,
      cwd,
      executionMode,
      antigravityStorageRoot,
      nativeBindingHash,
      proxyFingerprint: proxyFingerprint || null,
      state: "warming",
      claimed: false,
      invalidated: false,
      closed: false,
      adapter: null,
      timer: null,
      createdAt: Date.now(),
      requests: new Map(),
      adapterCreatedPromise: new Promise((resolve) => { resolveAdapterCreated = resolve; }),
      initializedPromise: new Promise((resolve) => { resolveInitialized = resolve; }),
      readyPromise: null,
    };
    touch(entry, session);

    entry.readyPromise = (async () => {
      let initSettled = false;
      const settleInit = (ok) => {
        if (initSettled) return;
        initSettled = true;
        resolveInitialized(Boolean(ok));
      };
      try {
        const adapter = await Promise.resolve(relay._createAdapter("antigravity", {
          cwd,
          executionMode,
          ...(antigravityStorageRoot ? { antigravityStorageRoot } : {}),
          onEvent: () => {},
          onApproval: async () => "decline",
          onPermission: async () => ({ outcome: { outcome: "cancelled" } }),
          onInteractionRequest: async () => ({ action: "cancel" }),
        }));
        entry.adapter = adapter;
        resolveAdapterCreated(adapter);
        if (entry.invalidated || entry.closed || relay.closing || adapter.antigravityTransport !== "native-acp"
            || (!entry.claimed && (pool.size > capacity() || relay.cliIsUpdating?.("antigravity")))) {
          entry.state = "failed";
          settleInit(false);
          if (!entry.claimed) await closeEntry(entry);
          return false;
        }
        await adapter.start();
        if (entry.invalidated || entry.closed || relay.closing) {
          entry.state = "failed";
          settleInit(false);
          if (!entry.claimed) await closeEntry(entry);
          return false;
        }
        await adapter.initialize(ANTIGRAVITY_INIT_TIMEOUT_MS);
        if (entry.invalidated || entry.closed || relay.closing || !isAdapterHealthy(adapter)) {
          entry.state = "failed";
          settleInit(false);
          if (!entry.claimed) await closeEntry(entry);
          return false;
        }
        settleInit(true);
        // Trigger Antigravity's read-only backend boot (language server + auth +
        // model catalog) while unclaimed. If Turn 1 claims this process before
        // session/list returns, Turn 1 can send session/new immediately without
        // waiting on ListConversations' full history scan.
        if (!entry.claimed && typeof adapter.supportsSessionList === "function" && adapter.supportsSessionList() && typeof adapter.sessionList === "function") {
          await adapter.sessionList({ cwd }, ANTIGRAVITY_RPC_TIMEOUT_MS);
        }
        if (entry.claimed) {
          entry.state = "ready";
          return true;
        }
        if (entry.invalidated || entry.closed || relay.closing || !isAdapterHealthy(adapter)) {
          entry.state = "failed";
          if (!entry.claimed) await closeEntry(entry);
          return false;
        }
        entry.state = "ready";
        scheduleExpiry(entry);
        return true;
      } catch (_) {
        resolveAdapterCreated(entry.adapter || null);
        settleInit(false);
        entry.state = "failed";
        if (!entry.claimed) await closeEntry(entry);
        return false;
      }
    })();

    return { status: "warming", key };
  }

  // ACP image support is negotiated by initialize, before the optional
  // session/list scan. Reading it must not consume or extend the standby.
  relay._peekStandbyForImages = async function peekStandbyForImages({ project, nativeBindingHash }) {
    const entry = [...pool.values()].find(item => !item.antigravityStorageRoot && !item.closed
      && item.nativeBindingHash === nativeBindingHash && normPath(project) === normPath(item.cwd));
    if (!entry || relay.closing || ttlMs() <= 0) return null;
    if (!await entry.initializedPromise || pool.get(entry.key) !== entry || entry.invalidated || entry.claimed
      || entry.closed || relay.closing || ttlMs() <= 0 || !isAdapterHealthy(entry.adapter)) return null;
    return entry.adapter;
  };

  relay._claimStandbyAntigravity = function claimStandbyAntigravity(params = {}) {
    if (relay.closing || relay.noModelCalls || ttlMs() <= 0 || relay.cliIsUpdating?.("antigravity")) return null;
    for (const candidate of pool.values()) {
      if (!candidate.closed && ((candidate.proxyFingerprint || null) !== (params.proxyFingerprint || null)
          || candidate.nativeBindingHash !== params.nativeBindingHash)) void closeEntry(candidate);
    }
    const key = standbyKey(params);
    const entry = pool.get(key);
    if (!entry || entry.closed || (entry.state !== "ready" && entry.state !== "warming")) return null;
    if (entry.state === "ready" && !isAdapterHealthy(entry.adapter)) {
      void closeEntry(entry);
      return null;
    }
    entry.claimed = true;
    clearEntryTimer(entry);
    pool.delete(key);
    scheduleRefill(entry, params.sessionId);
    return entry;
  };

  relay.trimStandbyRuntimes = function trimStandbyRuntimes() {
    if (!pool.size && !refills.size) return;
    if (ttlMs() <= 0) return relay.closeStandbyRuntimes();
    const limit = capacity();
    const live = [...pool.values()].filter(entry => !entry.closed);
    const expires = Date.now() - ttlMs();
    const kept = Math.max(0, limit - (pool.size - live.length));
    return Promise.all(live.filter((entry, i) => i < live.length - kept || entry.touchedAt <= expires
      || (entry.state === "ready" && !isAdapterHealthy(entry.adapter))).map(closeEntry));
  };

  relay.closeStandbyRuntimes = async function closeStandbyRuntimes(engineId) {
    if (engineId && engineId !== "antigravity") return;
    if (closingAll) return closingAll;
    generation++;
    for (const timer of refills.values()) clearTimeout(timer);
    refills.clear();
    closingAll = Promise.all([...pool.values()].map(closeEntry)).then(results => {
      if (results.includes(false)) throw Object.assign(new Error("预热进程释放尚未确认"), { code: "ANTIGRAVITY_PREWARM_RELEASE_FAILED" });
    }).finally(() => { closingAll = null; });
    return closingAll;
  };

  relay.standbyRuntimeStatus = function standbyRuntimeStatus() {
    const current = [...pool.values()].filter(entry => !entry.closed).at(-1);
    if (!current) return null;
    return {
      engine: current.engine,
      state: current.state,
      cwd: current.cwd,
      createdAt: current.createdAt,
    };
  };
}

module.exports = { attachAntigravityPrewarm, ANTIGRAVITY_INIT_TIMEOUT_MS, ANTIGRAVITY_RPC_TIMEOUT_MS };
