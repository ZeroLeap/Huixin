"use strict";
const { normalizeErrorInfo } = require("./error-info");
const { PI_MODEL_CONTENT } = require("./pi-cache-observation");
const MAX_RETRIES = 2;
const RECOVERY_BUDGET_MS = 120000;
const MAX_AUTO_WAIT_MS = 60000;
const FIRST_CONTENT_TIMEOUT_MS = 180000;
const MAX_ERROR_PREVIEW_BYTES = 32768;
const ERROR_BODY_TIMEOUT_MS = 4000;
const EFFORT_FIRST_CONTENT_TIMEOUT_MS = Object.freeze({
  off: 180000,
  minimal: 180000,
  low: 180000,
  medium: 300000,
  high: 480000,
  xhigh: 600000,
  max: 900000,
});
function firstContentTimeoutForEffort(effort) {
  return typeof effort === "string" && Object.hasOwn(EFFORT_FIRST_CONTENT_TIMEOUT_MS, effort)
    ? EFFORT_FIRST_CONTENT_TIMEOUT_MS[effort]
    : FIRST_CONTENT_TIMEOUT_MS;
}
const NO_CONTENT_MESSAGE = "模型服务在等待时限内没有返回有效内容，本轮已停止；可以重试或切换来源。";
const NO_CONTENT_UNCONFIRMED_MESSAGE = "模型服务在等待时限内没有返回有效内容，停止请求已发送，结束状态尚未确认。";
const abortError = message => Object.assign(new Error(message || "Request cancelled"), { name: "AbortError" });
function retryAfter(value, now) {
  if (typeof value !== "string" || !value.trim()) return null;
  const text = value.trim();
  let deadline;
  if (/^\d+(?:\.\d+)?$/.test(text)) deadline = now + Number(text) * 1000;
  else if (/^[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(text)) deadline = Date.parse(text);
  return Number.isFinite(deadline) && deadline >= 0 && deadline <= 8640000000000000 ? Math.max(now, deadline) : null;
}
function category(status) {
  if (status === 429) return "rate_limit";
  if (status === 401 || status === 403) return "authentication";
  if (status === 408 || status === 409) return "transient";
  if (status >= 400 && status < 500) return "invalid_request";
  return status >= 500 ? "transient" : "unknown";
}
function isTransientHttpStatus(status) {
  return status === 408 || status === 409 || status === 429 || (status >= 500 && status < 600);
}
function observeSignals(entries) {
  entries = entries.filter(entry => entry.signal);
  const signal = AbortSignal.any(entries.map(entry => entry.signal));
  let source = null;
  const listeners = [];
  const cleanup = () => { for (const [upstream, listener] of listeners) upstream.removeEventListener("abort", listener); };
  for (const entry of entries) {
    const listener = () => {
      if (source == null) source = typeof entry.source === "function" ? entry.source() : entry.source;
      cleanup();
    };
    if (entry.signal.aborted) { listener(); break; }
    entry.signal.addEventListener("abort", listener, { once: true });
    listeners.push([entry.signal, listener]);
  }
  return { signal, source: () => source || "unknown", cleanup };
}
/**
 * Use Pi's existing provider request retry, never Agent/session prompt replay.
 * Injected fetch observes status, Retry-After and body termination before the SDK flattens errors.
 * Mid-stream recovery is deliberately manual: no response or tool is replayed here.
 */
class PiRequestRecovery {
  constructor({ fetch: fetchImpl = globalThis.fetch, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout, onWait = () => {}, effort = null, firstContentTimeoutMs = firstContentTimeoutForEffort(effort), noContentRetries = 0, maxRetries = MAX_RETRIES, recoveryBudgetMs = RECOVERY_BUDGET_MS, errorBodyMaxBytes = MAX_ERROR_PREVIEW_BYTES, errorBodyTimeoutMs = ERROR_BODY_TIMEOUT_MS } = {}) {
    if (!Number.isSafeInteger(firstContentTimeoutMs) || firstContentTimeoutMs < 0 || firstContentTimeoutMs > 2147483647) throw new TypeError("Invalid Pi first content timeout");
    this.fetch = fetchImpl; this.now = now; this.setTimer = setTimer; this.clearTimer = clearTimer; this.onWait = onWait;
    this.firstContentTimeoutMs = firstContentTimeoutMs;
    this.maxRetries = Number.isSafeInteger(maxRetries) && maxRetries >= 0 ? maxRetries : MAX_RETRIES;
    this.recoveryBudgetMs = Number.isSafeInteger(recoveryBudgetMs) && recoveryBudgetMs > 0 ? recoveryBudgetMs : RECOVERY_BUDGET_MS;
    this.noContentRetries = Number.isSafeInteger(noContentRetries) && noContentRetries > 0 ? Math.min(noContentRetries, this.maxRetries) : 0;
    this.errorBodyMaxBytes = Number.isSafeInteger(errorBodyMaxBytes) && errorBodyMaxBytes > 0 ? errorBodyMaxBytes : MAX_ERROR_PREVIEW_BYTES;
    this.errorBodyTimeoutMs = Number.isSafeInteger(errorBodyTimeoutMs) && errorBodyTimeoutMs >= 0 ? errorBodyTimeoutMs : ERROR_BODY_TIMEOUT_MS;
    this.retries = 0; this.stepRetries = 0; this.completedSteps = 0; this.attempts = 0; this.deadline = null; this.errorInfo = null; this.requests = new Set(); this.pendingSettlements = new Set();
  }
  async _readBoundedErrorBody(response, signal) {
    const maxBytes = this.errorBodyMaxBytes;
    const timeoutMs = this.errorBodyTimeoutMs;
    const body = response && response.body;
    const toUint8 = (chunk) => {
      if (chunk == null) return new Uint8Array(0);
      if (chunk instanceof Uint8Array) return chunk;
      if (typeof chunk === "string") return Buffer.from(chunk, "utf8");
      if (ArrayBuffer.isView(chunk)) return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      if (chunk instanceof ArrayBuffer) return new Uint8Array(chunk);
      return Buffer.from(String(chunk), "utf8");
    };
    if (body && typeof body.getReader === "function") {
      const reader = body.getReader();
      const chunks = [];
      let total = 0;
      let stopped = false;
      let timer = null;
      let cancelSentinelResolve = null;
      const stopRead = new Promise((resolve) => { cancelSentinelResolve = resolve; });
      const triggerStop = () => {
        if (stopped) return;
        stopped = true;
        Promise.resolve().then(() => reader.cancel()).catch(() => {});
        cancelSentinelResolve({ done: true, value: undefined, stopped: true });
      };
      const onAbort = () => triggerStop();
      if (signal) {
        if (signal.aborted) triggerStop();
        else signal.addEventListener("abort", onAbort, { once: true });
      }
      if (!stopped && timeoutMs > 0) {
        timer = this.setTimer(() => { timer = null; triggerStop(); }, timeoutMs);
      }
      try {
        while (!stopped && total < maxBytes) {
          const step = await Promise.race([reader.read(), stopRead]);
          if (!step || step.done || stopped) break;
          const bytes = toUint8(step.value);
          if (!bytes.byteLength) continue;
          const remaining = maxBytes - total;
          if (bytes.byteLength >= remaining) {
            chunks.push(bytes.subarray(0, remaining));
            total = maxBytes;
            stopped = true;
            try { const p = reader.cancel(); if (p && typeof p.catch === "function") p.catch(() => {}); } catch (_) {}
            break;
          }
          chunks.push(bytes);
          total += bytes.byteLength;
        }
      } catch (_) {
      } finally {
        if (timer != null) { this.clearTimer(timer); timer = null; }
        if (signal) signal.removeEventListener("abort", onAbort);
        try { reader.releaseLock(); } catch (_) {}
      }
      return Buffer.concat(chunks, total);
    }
    if (body && typeof body[Symbol.asyncIterator] === "function") {
      const iter = body[Symbol.asyncIterator]();
      const chunks = [];
      let total = 0;
      let stopped = false;
      let timer = null;
      let cancelSentinelResolve = null;
      const stopRead = new Promise((resolve) => { cancelSentinelResolve = resolve; });
      const triggerStop = () => {
        if (stopped) return;
        stopped = true;
        if (typeof iter.return === "function") Promise.resolve().then(() => iter.return()).catch(() => {});
        cancelSentinelResolve({ done: true, value: undefined, stopped: true });
      };
      const onAbort = () => triggerStop();
      if (signal) {
        if (signal.aborted) triggerStop();
        else signal.addEventListener("abort", onAbort, { once: true });
      }
      if (!stopped && timeoutMs > 0) {
        timer = this.setTimer(() => { timer = null; triggerStop(); }, timeoutMs);
      }
      try {
        while (!stopped && total < maxBytes) {
          const step = await Promise.race([iter.next(), stopRead]);
          if (!step || step.done || stopped) break;
          const bytes = toUint8(step.value);
          if (!bytes.byteLength) continue;
          const remaining = maxBytes - total;
          if (bytes.byteLength >= remaining) {
            chunks.push(bytes.subarray(0, remaining));
            total = maxBytes;
            stopped = true;
            if (typeof iter.return === "function") Promise.resolve().then(() => iter.return()).catch(() => {});
            break;
          }
          chunks.push(bytes);
          total += bytes.byteLength;
        }
      } catch (_) {
      } finally {
        if (timer != null) { this.clearTimer(timer); timer = null; }
        if (signal) signal.removeEventListener("abort", onAbort);
      }
      return Buffer.concat(chunks, total);
    }
    if (typeof response?.arrayBuffer === "function") {
      let timer = null;
      try {
        const readPromise = response.arrayBuffer();
        const raced = timeoutMs > 0
          ? await Promise.race([
              readPromise,
              new Promise((resolve) => { timer = this.setTimer(() => { timer = null; resolve(null); }, timeoutMs); }),
            ])
          : await readPromise;
        if (!raced) return Buffer.alloc(0);
        return Buffer.from(raced.slice(0, maxBytes));
      } catch (_) {
        return Buffer.alloc(0);
      } finally {
        if (timer != null) { this.clearTimer(timer); timer = null; }
      }
    }
    return null;
  }
  options(options = {}, turnSignal) {
    const controller = new AbortController();
    const request = { controller, timer: null, calls: 0, observers: [], abortSource: "recovery_budget", flows: new Set() };
    const observed = observeSignals([{ signal: options.signal, source: "sdk" }, { signal: turnSignal, source: () => {
      // Latch the first observed cancellation, never expose its arbitrary reason.
      const source = turnSignal.reason?.mhAbortSource;
      return ["user", "host_stop", "host_shutdown", "turn_timeout"].includes(source) ? source : "host_stop";
    } }, { signal: controller.signal, source: () => request.abortSource }]);
    const signal = observed.signal;
    request.observers.push(observed); this.requests.add(request);
    const clear = () => { this.clearTimer(request.timer); request.timer = null; };
    const armBudget = () => {
      clear();
      if (this.deadline == null) this.deadline = this.now() + this.recoveryBudgetMs;
      request.timer = this.setTimer(() => {
        if (signal.aborted) return;
        if (request.attempt === this.attempts) {
          this.errorInfo = normalizeErrorInfo({ ...this.errorInfo, category: "timeout", attempts: this.attempts, retries: this.retries, abortSource: "recovery_budget" });
          this.timedOut = true;
        }
        controller.abort({ mhAbortSource: "recovery_budget" });
      }, Math.max(0, this.deadline - this.now()));
    };
    const fetch = async (input, init = {}) => {
      if (signal.aborted) {
        if (observed.source() !== "response_no_content") this.errorInfo = normalizeErrorInfo({ category: observed.source() === "recovery_budget" ? "timeout" : "cancelled", abortSource: observed.source(), phase: "request", retries: this.retries, attempts: this.attempts, retryable: false });
        throw Object.assign(new Error("Request cancelled"), { name: "AbortError" });
      }
      if (request.calls && (this.stepRetries >= this.maxRetries || (this.deadline != null && this.now() >= this.deadline))) {
        this.timedOut = true;
        controller.abort({ mhAbortSource: "recovery_budget" });
        this.errorInfo = normalizeErrorInfo({ category: "timeout", phase: "request", abortSource: "recovery_budget", attempts: this.attempts, retries: this.retries, retryable: false });
        throw Object.assign(new Error("Pi request recovery budget exhausted"), { name: "AbortError" });
      }
      const outerCombined = observeSignals([{ signal: init.signal, source: () => signal.aborted && init.signal.reason === signal.reason ? observed.source() : "sdk" },
        { signal, source: observed.source }]);
      request.observers.push(outerCombined);
      const outerSignal = outerCombined.signal;
      const openAttempt = async (isInternalRetry = false) => {
        for (;;) {
          if (isInternalRetry || request.calls++) { this.retries++; this.stepRetries++; }
          isInternalRetry = false;
          this.attempts++;
          const attempt = this.attempts;
          request.attempt = attempt;
          const flowController = new AbortController();
          const flow = { contentTimer: null, finished: false, headers: null, hasContent: false, stepCounted: false, retryNoContent: false, controller: flowController, reader: null };
          request.flows.add(flow);
          const clearContent = () => { this.clearTimer(flow.contentTimer); flow.contentTimer = null; };
          const combined = observeSignals([{ signal: outerSignal, source: outerCombined.source },
            { signal: flowController.signal, source: () => "response_no_content" }]);
          request.observers.push(combined);
          const combinedSignal = combined.signal;
          const record = info => {
            // A late read/cancel from an older stream must not replace the latest request.
            if (attempt === this.attempts) this.errorInfo = normalizeErrorInfo({ ...info, attempts: this.attempts, retries: this.retries });
          };
          const canRetryPreContent = () => !outerSignal.aborted && !flow.hasContent && this.noContentRetries > 0 && this.completedSteps > 0 && this.stepRetries < this.noContentRetries;
          record({ phase: "request", streamState: "not_started" });
          if (this.firstContentTimeoutMs > 0) flow.contentTimer = this.setTimer(() => {
            flow.contentTimer = null;
            if (combinedSignal.aborted || flow.finished || request.attempt !== attempt || flow.hasContent) return;
            if (canRetryPreContent()) {
              flow.retryNoContent = true;
              record({ category: "timeout", abortSource: "response_no_content", phase: flow.headers ? "response_body" : "request",
                httpStatus: flow.headers || null, streamState: flow.headers ? "interrupted" : "not_started", retryable: true, executionEnded: null });
              flowController.abort({ mhAbortSource: "response_no_content" });
              if (flow.reader) Promise.resolve().then(() => flow.reader.cancel(abortError(NO_CONTENT_MESSAGE))).catch(() => {});
              return;
            }
            request.abortSource = "response_no_content";
            if (attempt === this.attempts) this.timedOut = true;
            record({ category: "timeout", abortSource: "response_no_content", phase: flow.headers ? "response_body" : "request",
              httpStatus: flow.headers || null, streamState: flow.headers ? "interrupted" : "not_started", retryable: false, executionEnded: false });
            controller.abort({ mhAbortSource: "response_no_content" });
          }, this.firstContentTimeoutMs);
          const onContent = () => {
            if (request.attempt === attempt && !combinedSignal.aborted) {
              flow.hasContent = true;
              if (!flow.stepCounted) {
                flow.stepCounted = true;
                this.completedSteps++;
                this.stepRetries = 0;
                this.deadline = null;
              }
              clearContent();
            }
          };
          let response;
          try { response = await this.fetch(input, { ...init, signal: combinedSignal, [PI_MODEL_CONTENT]: onContent }); }
          catch (cause) {
            clearContent(); flow.finished = true;
            if (flow.retryNoContent && !outerSignal.aborted) {
              combined.cleanup();
              this.onWait(this.errorInfo);
              isInternalRetry = true;
              continue;
            }
            const noContent = combined.source() === "response_no_content";
            record({ category: noContent || combined.source() === "recovery_budget" ? "timeout" : combinedSignal.aborted ? "cancelled" : "transport", retryable: noContent ? false : combined.source() === "recovery_budget" || !combinedSignal.aborted,
              phase: "request", executionEnded: combinedSignal.aborted ? cause?.name === "AbortError" : null, abortSource: combinedSignal.aborted ? combined.source() : cause?.name === "AbortError" ? "unknown" : "network" });
            combined.cleanup();
            outerCombined.cleanup();
            if (!combinedSignal.aborted && attempt === this.attempts) armBudget();
            throw noContent ? abortError(NO_CONTENT_MESSAGE) : cause;
          }
          clear();
          return { attempt, flow, clearContent, combined, combinedSignal, record, canRetryPreContent, response };
        }
      };
      let active = await openAttempt(false);
      const { response } = active;
      if (response.ok) {
        active.flow.headers = response.status;
        active.record({ httpStatus: response.status, phase: "response_headers", streamState: response.body ? "not_started" : "ended" });
        if (!response.body) { active.clearContent(); active.flow.finished = true; active.combined.cleanup(); outerCombined.cleanup(); return response; }
        let bodyCancelled = false, released = false, streamController, enqueuedBytes = 0;
        const bindReader = state => {
          const reader = state.response.body.getReader();
          state.flow.reader = reader;
          state.reader = reader;
          state.readFailed = false;
          state.confirmReadFailure = () => {};
          // A native fetch may error the reader before cancel() runs. That real
          // terminal rejection is evidence even when cancel subsequently rejects.
          reader.closed.catch(() => { state.readFailed = true; state.confirmReadFailure(); });
          return state;
        };
        bindReader(active);
        const releaseActive = state => {
          if (!state || state.released) return;
          state.released = true;
          state.clearContent();
          state.flow.finished = true;
          state.combinedSignal.removeEventListener("abort", abortBody);
          try { state.reader?.releaseLock(); } catch {}
          state.combined.cleanup();
        };
        const release = () => {
          if (!released) {
            released = true;
            releaseActive(active);
            outerCombined.cleanup();
          }
        };
        const abortBody = () => {
          if (bodyCancelled || released || active.flow.retryNoContent) return;
          bodyCancelled = true;
          const cur = active;
          cur.clearContent();
          const source = cur.combined.source();
          if (source === "sdk") {
            // The SDK itself aborted its per-request signal after consuming a terminal SSE event or error frame.
            // Do not stall turn completion for 1000ms or mark the completed/errored request as unconfirmed.
            cur.record({ httpStatus: cur.response.status, phase: "response_body", streamState: "cancelled", category: "cancelled", retryable: false, abortSource: "sdk", executionEnded: true });
            Promise.resolve().then(() => cur.reader.cancel()).catch(() => {}).finally(() => release());
            return;
          }
          const noContent = source === "response_no_content", cause = abortError(noContent ? NO_CONTENT_MESSAGE : "Request cancelled");
          const info = { httpStatus: cur.response.status, phase: "response_body", streamState: noContent ? "interrupted" : "cancelled",
            category: noContent || source === "recovery_budget" ? "timeout" : "cancelled", retryable: false, abortSource: source };
          cur.record({ ...info, executionEnded: false });
          let resolveSettlement;
          const settlement = new Promise(resolve => { resolveSettlement = resolve; }); this.pendingSettlements.add(settlement);
          let settled = false;
          const finish = confirmed => { if (settled) return; settled = true; this.clearTimer(settleTimer);
            if (noContent && !confirmed) cause.message = NO_CONTENT_UNCONFIRMED_MESSAGE;
            cur.record({ ...info, executionEnded: confirmed }); try { streamController.error(cause); } catch {} release();
            this.pendingSettlements.delete(settlement); resolveSettlement(); };
          // Do not fake a confirmed stop when a custom transport ignores both
          // abort and body cancellation. Native fetch normally settles at once.
          const settleTimer = this.setTimer(() => finish(false), 1000);
          cur.confirmReadFailure = () => finish(true);
          if (cur.readFailed) finish(true);
          else Promise.resolve().then(() => cur.reader.cancel(cause)).then(() => finish(true), () => { if (cur.readFailed) finish(true); });
        };
        const retryInBody = async () => {
          const prev = active;
          if (prev.flow.retryNoContent) {
            prev.record({ category: "timeout", abortSource: "response_no_content", phase: "response_body",
              httpStatus: prev.response.status, streamState: "interrupted", retryable: true, executionEnded: null });
          }
          releaseActive(prev);
          this.onWait(this.errorInfo);
          let next;
          for (;;) {
            next = await openAttempt(true);
            if (next.response.ok && next.response.body) break;
            next.clearContent(); next.flow.finished = true;
            const status = next.response.status;
            const canRetryStatus = isTransientHttpStatus(status) && this.stepRetries < this.maxRetries && !outerSignal.aborted;
            next.record({ category: category(status), httpStatus: status, retryable: canRetryStatus, phase: "response_headers" });
            next.combined.cleanup();
            if (!canRetryStatus) {
              throw Object.assign(new Error(`Provider retry failed with HTTP ${status}`), { status });
            }
            this.onWait(this.errorInfo);
            await new Promise((resolve, reject) => {
              if (outerSignal.aborted) return reject(abortError());
              let timer;
              const onAbort = () => { this.clearTimer(timer); reject(abortError()); };
              outerSignal.addEventListener("abort", onAbort, { once: true });
              timer = this.setTimer(() => { outerSignal.removeEventListener("abort", onAbort); resolve(); }, Math.min(4000, 1000 * Math.max(1, this.stepRetries)));
            });
          }
          next.flow.headers = next.response.status;
          next.record({ httpStatus: next.response.status, phase: "response_headers", streamState: "not_started" });
          active = bindReader(next);
          active.combinedSignal.addEventListener("abort", abortBody, { once: true });
          if (active.combinedSignal.aborted) { abortBody(); return; }
          if (enqueuedBytes > 0) {
            streamController.enqueue(new Uint8Array([10, 10]));
            enqueuedBytes = 0;
          }
        };
        const body = new ReadableStream({
          start: stream => { streamController = stream; active.combinedSignal.addEventListener("abort", abortBody, { once: true }); if (active.combinedSignal.aborted) abortBody(); },
          pull: async stream => {
            while (!bodyCancelled) {
              if (!active.flow.retryNoContent) active.record({ httpStatus: active.response.status, phase: "response_body", streamState: "reading" });
              try {
                const chunk = await active.reader.read();
                if (bodyCancelled) return;
                if (chunk.done) {
                  if (active.flow.retryNoContent && !outerSignal.aborted) {
                    try { await retryInBody(); continue; }
                    catch (retryErr) { if (!bodyCancelled) { stream.error(retryErr); release(); } return; }
                  }
                  active.record({ httpStatus: active.response.status, phase: "response_body", streamState: "ended" });
                  stream.close(); release(); return;
                }
                enqueuedBytes += chunk.value?.byteLength || 0;
                stream.enqueue(chunk.value);
                return;
              } catch (cause) {
                active.readFailed = true; active.confirmReadFailure();
                if (bodyCancelled) return;
                if ((active.flow.retryNoContent || (!outerSignal.aborted && active.canRetryPreContent())) && !outerSignal.aborted) {
                  if (!active.flow.retryNoContent) {
                    active.record({ httpStatus: active.response.status, phase: "response_body", streamState: "interrupted",
                      category: "transport", retryable: true, abortSource: "network", executionEnded: null });
                  }
                  try { await retryInBody(); continue; }
                  catch (retryErr) { if (!bodyCancelled) { stream.error(retryErr); release(); } return; }
                }
                active.record({ httpStatus: active.response.status, phase: "response_body", streamState: "interrupted",
                  category: active.combined.source() === "recovery_budget" ? "timeout" : active.combinedSignal.aborted ? "cancelled" : "transport", retryable: false,
                  abortSource: active.combinedSignal.aborted ? active.combined.source() : cause?.name === "AbortError" ? "unknown" : "network" });
                stream.error(cause); release(); return;
              }
            }
          },
          cancel: async reason => {
            if (bodyCancelled) return;
            bodyCancelled = true;
            active.clearContent();
            active.record({ httpStatus: active.response.status, phase: "response_body", streamState: "cancelled", category: "cancelled", retryable: false,
              abortSource: active.combinedSignal.aborted ? active.combined.source() : "sdk" });
            try { await active.reader.cancel(reason); } finally { release(); }
          },
        }, { highWaterMark: 0 });
        return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
      }
      active.clearContent();
      const now = this.now();
      const transient = isTransientHttpStatus(response.status);
      const isCloudflare52x = response.status >= 520 && response.status <= 530;
      let retryAt = transient ? retryAfter(response.headers.get("retry-after"), now) : null;
      let cappedCloudflareRetry = false;
      if (isCloudflare52x && retryAt != null && retryAt - now > 5000) {
        retryAt = now + 3000;
        cappedCloudflareRetry = true;
      }
      active.record({ category: category(response.status), httpStatus: response.status, retryable: transient, phase: "response_headers",
        retryAt: retryAt == null ? null : new Date(retryAt).toISOString() });
      active.combined.cleanup();
      outerCombined.cleanup();
      if (transient && this.deadline == null) this.deadline = now + this.recoveryBudgetMs;
      const wait = retryAt == null ? 0 : retryAt - now;
      const automatic = response.headers.get("x-should-retry") !== "false" && transient && this.stepRetries < this.maxRetries && wait <= MAX_AUTO_WAIT_MS && now + wait < this.deadline;
      // Do not trust x-should-retry=true to override authentication, parameter errors,
      // exhausted budgets or a long cooldown. The native SDK sees the real status.
      const headers = new Headers(response.headers);
      headers.set("x-should-retry", automatic ? "true" : "false");
      // Use only a validated Retry-After; the SDK also supports an unrelated
      // retry-after-ms header which must not shorten this server deadline.
      headers.delete("retry-after-ms");
      if (retryAt == null) headers.delete("retry-after");
      else if (cappedCloudflareRetry) headers.set("retry-after", "3");
      if (automatic && active.attempt === this.attempts) { armBudget(); this.onWait(this.errorInfo); }
      let responseBody = response.body;
      try {
        if (response.status >= 400 && response.status < 500 && response.body) {
          try {
            const buf = await this._readBoundedErrorBody(response, signal);
            if (buf) {
              responseBody = buf;
              headers.delete("content-length");
              headers.delete("content-encoding");
              const preview = buf.toString("utf8");
              let detectedCode = null;
              try {
                const parsed = JSON.parse(preview);
                const rawCode = parsed?.error?.code ?? parsed?.code ?? parsed?.error?.type ?? parsed?.errorCode;
                if (typeof rawCode === "string" && rawCode.trim()) detectedCode = rawCode.trim().slice(0, 120);
              } catch (_) {
                const m = preview.match(/"(?:code|errorCode|error_code|type)"\s*:\s*"([^"\\]{1,120})"/i);
                if (m) detectedCode = m[1].trim();
              }
              if (detectedCode && active.attempt === this.attempts) {
                this.providerErrorCode = detectedCode;
              }
            }
          } catch (_) {}
        }
      } finally {
        active.flow.finished = true;
      }
      return new Response(responseBody, { status: response.status, statusText: response.statusText, headers });
    };
    return { ...options, signal, fetch, maxRetries: Math.max(0, this.maxRetries - this.stepRetries), maxRetryDelayMs: MAX_AUTO_WAIT_MS };
  }
  async settlePending() { await Promise.all([...this.pendingSettlements]); }
  close() { for (const request of this.requests) { this.clearTimer(request.timer); for (const flow of request.flows) this.clearTimer(flow.contentTimer);
    if ([...request.flows].some(flow => !flow.finished) && !request.controller.signal.aborted) { request.abortSource = "host_shutdown"; request.controller.abort({ mhAbortSource: "host_shutdown" }); }
    for (const observed of request.observers) observed.cleanup(); } this.requests.clear(); }
}
module.exports = { PiRequestRecovery, retryAfter, MAX_RETRIES, RECOVERY_BUDGET_MS, MAX_AUTO_WAIT_MS, FIRST_CONTENT_TIMEOUT_MS, EFFORT_FIRST_CONTENT_TIMEOUT_MS, firstContentTimeoutForEffort, NO_CONTENT_MESSAGE, NO_CONTENT_UNCONFIRMED_MESSAGE };
