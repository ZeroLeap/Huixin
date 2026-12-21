'use strict';

// Live-acceptance guard, not a production transport or an OS/network sandbox.
// Count actual selected-source HTTP inference requests, including tool followups.
const paths = Object.freeze({ 'openai-completions': 'chat/completions', 'openai-responses': 'responses', 'anthropic-messages': 'messages' });
function safeError(code) { return Object.assign(new Error(code), { code }); }
function installModelCallBudget({ baseUrl, api, model, limit = 12 } = {}) {
  if (!paths[api] || typeof model !== 'string' || !model.trim() || !Number.isSafeInteger(limit) || limit < 0) throw safeError('MODEL_BUDGET_INVALID_CONFIG');
  let base;
  try { base = new URL(baseUrl); } catch { throw safeError('MODEL_BUDGET_INVALID_CONFIG'); }
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.search || base.hash) throw safeError('MODEL_BUDGET_INVALID_CONFIG');
  const prefix = base.pathname.replace(/\/+$/, '') + '/';
  const inferencePaths = new Set(Object.values(paths).map(suffix => prefix + suffix));
  const selectedPath = prefix + paths[api];
  const original = globalThis.fetch;
  if (typeof original !== 'function') throw safeError('MODEL_BUDGET_FETCH_UNAVAILABLE');
  let attemptedRequests = 0, successfulHeaders = 0, blockedRequests = 0, cancelledRequests = 0, stoppedReason = null, restored = false;
  function block(code) { blockedRequests++; throw safeError(code); }
  async function wrapped(input, init) {
    let url;
    try { url = new URL(input instanceof Request ? input.url : input); }
    catch { return original(input, init); }
    const method = String(init?.method || (input instanceof Request ? input.method : 'GET')).toUpperCase();
    if (method !== 'POST' || url.origin !== base.origin || !inferencePaths.has(url.pathname)) return original(input, init);
    if (stoppedReason) return block('MODEL_BUDGET_STOPPED');
    if (url.pathname !== selectedPath || url.search || url.hash) return block('MODEL_BUDGET_PROTOCOL_MISMATCH');
    let body;
    try {
      const value = init?.body !== undefined ? init.body : input instanceof Request ? await input.clone().text() : undefined;
      if (typeof value !== 'string' && !(value instanceof Uint8Array)) return block('MODEL_BUDGET_INVALID_BODY');
      const text = typeof value === 'string' ? value : new TextDecoder().decode(value);
      if (text.length > 2_000_000) return block('MODEL_BUDGET_INVALID_BODY');
      body = JSON.parse(text);
    } catch (error) {
      if (error.code?.startsWith('MODEL_BUDGET_')) throw error;
      return block('MODEL_BUDGET_INVALID_BODY');
    }
    // Recheck after asynchronous Request cloning: concurrent callers share one budget.
    if (stoppedReason) return block('MODEL_BUDGET_STOPPED');
    if (!body || typeof body !== 'object' || body.model !== model) return block('MODEL_BUDGET_MODEL_MISMATCH');
    if (attemptedRequests >= limit) return block('MODEL_BUDGET_LIMIT_REACHED');
    attemptedRequests++;
    const signal = init?.signal || (input instanceof Request ? input.signal : null);
    let cancellationRecorded = false;
    function requestError(error, stream = false) {
      if (signal?.aborted || error?.name === 'AbortError') {
        if (!cancellationRecorded) cancelledRequests++;
        cancellationRecorded = true;
        return Object.assign(safeError('MODEL_BUDGET_CANCELLED'), { name: 'AbortError' });
      }
      stoppedReason = stream ? 'MODEL_STREAM_FAILURE' : 'MODEL_TRANSPORT_FAILURE';
      return safeError(stream ? 'MODEL_BUDGET_STREAM_FAILED' : 'MODEL_BUDGET_TRANSPORT_FAILED');
    }
    try {
      // A redirect could forward the key or bypass this guard's selected endpoint.
      const response = await original(input, { ...init, redirect: 'error' });
      if (!response.ok) stoppedReason = 'MODEL_HTTP_FAILURE';
      else successfulHeaders++;
      if (!response.body || !response.ok) return response;
      const reader = response.body.getReader();
      const observed = new Response(new ReadableStream({
        async pull(controller) {
          try {
            const item = await reader.read();
            if (item.done) controller.close(); else controller.enqueue(item.value);
          } catch (error) { controller.error(requestError(error, true)); }
        },
        cancel(reason) { return reader.cancel(reason); },
      }, { highWaterMark: 0 }), { status: response.status, statusText: response.statusText, headers: response.headers });
      for (const name of ['url', 'redirected', 'type']) Object.defineProperty(observed, name, { value: response[name] });
      return observed;
    } catch (error) {
      throw requestError(error);
    }
  }
  globalThis.fetch = wrapped;
  return {
    snapshot() { return { limit, attemptedRequests, successfulHeaders, blockedRequests, cancelledRequests, stopped: stoppedReason !== null, stoppedReason, restored }; },
    restore() {
      if (restored) return true;
      if (globalThis.fetch !== wrapped) return false;
      globalThis.fetch = original; restored = true; return true;
    },
  };
}
module.exports = { installModelCallBudget };
