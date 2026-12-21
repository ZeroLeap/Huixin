"use strict";

const { seedBaseline, fullFrame, sessionFrames } = require("./session-patch");
const { writerOf, publishEvent, eventFrame } = require("./event-writer");

// One publisher per relay. State belongs to the live session object so a
// replacement cannot inherit a former session's delta baseline or timer.
function createSessionPush({ lookup, mirror }) {
  const listeners = new Set();
  const states = new WeakMap();
  const timers = new Set();

  function stateFor(session) {
    let state = states.get(session);
    if (!state) {
      state = { rev: null, count: null, baseline: null, ids: new Set(), hinted: 0,
        full: false, textOnly: true, timer: null, lastAt: -Infinity, cost: 0 };
      states.set(session, state);
    }
    return state;
  }
  function groupOwner(session) {
    if (!session.parentSessionId || session.panelSideChatOf) return null;
    const lane = lookup(session.parentSessionId);
    const id = lane?.groupLane?.parentSessionId;
    if (!id || lane.parentSessionId !== id) return null;
    return lookup(id)?.groupLanes?.[lane.groupLane.memberId] === session.parentSessionId ? id : null;
  }
  function receivesChild(listener, session, groupId) {
    return listener.sessionId && listener.sessionId !== session.id &&
      (listener.sessionId === session.parentSessionId || listener.sessionId === groupId);
  }
  function receipt(listener, child, id, rev, frame) {
    return { frame, sent() {
      if (!listener.sessionId) return;
      if (!child) { listener.rev = rev; return; }
      const revisions = listener.childRevisions;
      if (!revisions) return;
      revisions.delete(id);
      if (revisions.size >= 128) {
        const oldest = revisions.keys().next().value;
        revisions.delete(oldest);
        if (listener.delta) releaseBaseline(oldest);
      }
      revisions.set(id, rev);
    } };
  }

  // Retain only the id while a client is blocked. Recheck current ownership
  // and always restart with a complete snapshot, even after the final event.
  function recovery(listener, id, child) {
    return () => {
      const session = lookup(id);
      if (!session || !listeners.has(listener)) return;
      if (child && (!lookup(listener.sessionId) || !receivesChild(listener, session, groupOwner(session)))) return;
      const state = states.get(session);
      if (listener.delta && (!child || listener.childPatch) && state?.rev === session.rev && !state.baseline) {
        state.baseline = seedBaseline(session, listener.indexed);
      }
      return receipt(listener, child, id, session.rev, fullFrame(session, child));
    };
  }

  function broadcast(session, state, change, immediate) {
    const groupId = groupOwner(session);
    let frames;
    for (const listener of listeners) {
      const child = Boolean(listener.sessionId && listener.sessionId !== session.id);
      if (child && !receivesChild(listener, session, groupId)) continue;
      const rev = child ? listener.childRevisions?.get(session.id) : listener.rev;
      if (!immediate && listener.sessionId && rev === session.rev) continue;
      const patch = Boolean(listener.sessionId && (child ? listener.childPatch : listener.patch));
      const delta = patch && listener.delta;
      writerOf(listener).send(session.id, () => {
        frames ??= sessionFrames(session, state.rev, state.baseline, change);
        const frame = frames.frame(child, patch && rev === state.rev, delta, delta && listener.indexed);
        return receipt(listener, child, session.id, session.rev, frame);
      }, recovery(listener, session.id, child));
    }
    state.baseline = frames?.finish() || null;
  }

  function cancelTimer(state) {
    if (!state.timer) return;
    clearTimeout(state.timer);
    timers.delete(state.timer);
    state.timer = null;
  }

  // Every hinted change must account for exactly one revision. A gap or
  // deletion invalidates the patch for all subscribers, including group mirrors.
  function flush(session, state, immediate, options) {
    cancelTimer(state);
    const count = session.messages?.length || 0;
    const raw = options?.changedMessageIds;
    const explicit = !options?.full && (Array.isArray(raw) || raw instanceof Set);
    const touches = !immediate ? 0 : Number.isInteger(options?.touches) && options.touches >= 0 ? options.touches : 1;
    const complete = !state.full && (immediate ? explicit : state.ids.size > 0) &&
      state.rev !== null && Number.isSafeInteger(session.rev) && session.rev > state.rev &&
      session.rev === state.rev + state.hinted + touches && count >= state.count;
    let change = null;
    if (complete) {
      const ids = new Set(state.ids);
      if (explicit) for (const id of raw) if (typeof id === "string" && id) ids.add(id);
      // A coalesced change to this message can cover more than the explicit
      // field hint supplied by a subsequent synchronous transition.
      let fields;
      if (options?.fieldDeltas instanceof Map) {
        fields = new Map(options.fieldDeltas);
        for (const id of state.ids) fields.delete(id);
      }
      change = { ids, fields, textOnly: !immediate && state.textOnly };
    }
    const started = performance.now();
    if (session.groupLane?.parentSessionId) {
      mirror(session, { immediate, messageIds: change?.ids || null, textOnly: change?.textOnly || false });
    }
    broadcast(session, state, change, immediate);
    state.rev = session.rev;
    state.count = count;
    state.hinted = 0;
    state.ids.clear();
    state.textOnly = true;
    state.full = false;
    state.lastAt = performance.now();
    if (!immediate) state.cost = state.lastAt - started;
  }

  function emitSession(session, options) {
    flush(session, stateFor(session), true, options);
  }
  function emitSessionSoon(session, messageId, options) {
    // A group mirror must stay up-to-date even without a connected client.
    if (!listeners.size && !session.groupLane?.parentSessionId) return;
    const state = stateFor(session);
    state.textOnly &&= options?.textOnly === true;
    state.hinted++;
    if (typeof messageId === "string" && messageId) state.ids.add(messageId);
    else state.full = true;
    if (options?.now) return flush(session, state, false);
    if (state.timer) return;
    const gap = Math.min(500, Math.max(40, state.cost * 4));
    const wait = gap - (performance.now() - state.lastAt);
    if (wait <= 0) return flush(session, state, false);
    state.timer = setTimeout(() => {
      cancelTimer(state);
      if (lookup(session.id) === session) flush(session, state, false);
    }, Math.ceil(wait));
    state.timer.unref?.();
    timers.add(state.timer);
  }

  function releaseBaseline(id) {
    const session = lookup(id);
    const state = session && states.get(session);
    if (!state?.baseline) return;
    const groupId = groupOwner(session);
    for (const reader of listeners) {
      if (reader.delta && (reader.sessionId === id ||
          reader.childRevisions?.has(id) && receivesChild(reader, session, groupId))) return;
    }
    state.baseline = null;
  }
  function subscribe(sessionId, res, options = {}) {
    const session = sessionId && lookup(sessionId);
    const patch = Boolean(options?.patch);
    const delta = patch && Boolean(options?.delta);
    const childPatch = patch && Boolean(options?.childPatch);
    const indexed = delta && Boolean(options?.indexed);
    const listener = { sessionId, res, patch, delta, childPatch, indexed, rev: session?.rev ?? null,
      childRevisions: session && childPatch ? new Map() : null };
    if (session) {
      const state = stateFor(session);
      if (!state.hinted && !state.timer) {
        if (state.rev !== session.rev) state.baseline = null;
        state.rev = session.rev;
        state.count = session.messages?.length || 0;
        if (delta && (!state.baseline || indexed && !state.baseline.order)) state.baseline = seedBaseline(session, indexed);
      }
    }
    listeners.add(listener);
    return () => unsubscribe(listener);
  }
  function unsubscribe(listener) {
    if (!listeners.delete(listener)) return;
    listener.writer?.close();
    if (!listener.delta) return;
    releaseBaseline(listener.sessionId);
    if (listener.childRevisions) for (const id of listener.childRevisions.keys()) releaseBaseline(id);
  }
  function close() {
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
    for (const listener of listeners) unsubscribe(listener);
  }
  function emitGlobal(type, fields) {
    if (listeners.size) publishEvent(listeners, type, { type, ...fields });
  }
  function emitBrowserActivity(session, { op, generation, revision, at }) {
    if (!listeners.size || lookup(session.id) !== session) return;
    const sessionId = session.id;
    const owns = id => {
      const current = lookup(sessionId);
      if (!id || current !== session || current.archived) return false;
      if (id === sessionId) return true;
      const lane = current.groupLane;
      const parent = lookup(id);
      return !current.panelSideChatOf && current.parentSessionId === id && lane?.parentSessionId === id &&
        !!lane.memberId && !parent?.archived && parent?.spaceId === current.spaceId && parent?.groupLanes?.[lane.memberId] === sessionId;
    };
    // Coalesce on slow links. Like a session recovery, recheck the live
    // membership at drain time. No URL, title, selector, text or pixels.
    let frame;
    for (const listener of listeners) {
      if (!owns(listener.sessionId)) continue;
      frame ??= eventFrame("browser-activity", { sessionId, op, generation, revision, at });
      writerOf(listener).send("browser:" + sessionId, () => frame, () => owns(listener.sessionId) ? frame : null);
    }
  }
  return { listeners, subscribe, emitGlobal, emitBrowserActivity, emitSession, emitSessionSoon, _closeSessionPush: close };
}

module.exports = { createSessionPush };
