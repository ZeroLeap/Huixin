"use strict";

const { eventFrame } = require("./event-writer");

const UNCACHEABLE = Symbol("uncacheable");
const itemJsonCache = new WeakMap();

function buildItemShape(val, depth) {
  if (val === null || (typeof val !== "object" && typeof val !== "function")) {
    return val === UNCACHEABLE ? UNCACHEABLE : val;
  }
  if (typeof val === "function" || depth > 2 || typeof val.toJSON === "function") return UNCACHEABLE;
  if (Array.isArray(val)) {
    if (Object.getPrototypeOf(val) !== Array.prototype) return UNCACHEABLE;
    const len = val.length;
    const arr = new Array(len);
    for (let i = 0; i < len; i++) {
      const s = buildItemShape(val[i], depth + 1);
      if (s === UNCACHEABLE) return UNCACHEABLE;
      arr[i] = s;
    }
    return { arr };
  }
  if (Object.getPrototypeOf(val) !== Object.prototype) return UNCACHEABLE;
  const keys = Object.keys(val);
  const len = keys.length;
  const vals = new Array(len);
  for (let i = 0; i < len; i++) {
    const s = buildItemShape(val[keys[i]], depth + 1);
    if (s === UNCACHEABLE) return UNCACHEABLE;
    vals[i] = s;
  }
  return { keys, vals };
}

function matchItemShape(val, shape) {
  if (shape === UNCACHEABLE) return false;
  if (shape === null || typeof shape !== "object") return Object.is(val, shape);
  if (!val || typeof val !== "object" || typeof val.toJSON === "function") return false;
  if (shape.arr !== undefined) {
    if (!Array.isArray(val) || Object.getPrototypeOf(val) !== Array.prototype) return false;
    const arr = shape.arr, len = arr.length;
    if (val.length !== len) return false;
    for (let i = 0; i < len; i++) {
      if (!matchItemShape(val[i], arr[i])) return false;
    }
    return true;
  }
  if (Array.isArray(val) || Object.getPrototypeOf(val) !== Object.prototype) return false;
  const keys = Object.keys(val), skeys = shape.keys, len = skeys.length;
  if (keys.length !== len) return false;
  const svals = shape.vals;
  for (let i = 0; i < len; i++) {
    if (keys[i] !== skeys[i] || !matchItemShape(val[keys[i]], svals[i])) return false;
  }
  return true;
}

function snapshotEntries(value, prior) {
  const len = value.length;
  const entries = new Array(len);
  const records = new Array(len);
  const priorRecords = prior?.records;
  for (let i = 0; i < len; i++) {
    const item = value[i];
    const prevRec = priorRecords && i < priorRecords.length ? priorRecords[i] : null;
    if (prevRec && matchItemShape(item, prevRec.shape)) {
      entries[i] = prevRec.json;
      records[i] = prevRec;
      continue;
    }
    if (item && typeof item === "object") {
      const cached = itemJsonCache.get(item);
      if (cached && matchItemShape(item, cached.shape)) {
        entries[i] = cached.json;
        records[i] = cached;
        continue;
      }
    }
    const json = JSON.stringify(item);
    const shape = buildItemShape(item, 0);
    const rec = { shape, json };
    if (item && typeof item === "object" && shape !== UNCACHEABLE) itemJsonCache.set(item, rec);
    entries[i] = json;
    records[i] = rec;
  }
  return { ref: value, entries, records };
}

// Snapshots describe what was on the wire, not just the identity of mutable
// objects. Only an explicitly text-only update can reuse heavy tool data.
function snapshot(record, previous, textOnly, execution = false) {
  const fields = new Map();
  for (const key of Object.keys(record)) {
    const value = record[key];
    if ((!execution && key === "id") || value === undefined) continue;
    const prior = previous?.get(key);
    if (textOnly && prior?.ref === value) {
      fields.set(key, prior);
    } else if (key === (execution ? "turnDiff" : "text") && typeof value === "string") {
      fields.set(key, { text: value });
    } else if (Array.isArray(value) && (execution ? key === "items" || key === "thoughts" : key === "tools")) {
      fields.set(key, snapshotEntries(value, prior));
    } else if (!execution && key === "execution" && value && typeof value === "object" && !Array.isArray(value)) {
      fields.set(key, { ref: value, nested: snapshot(value, prior?.nested, textOnly, true) });
    } else {
      fields.set(key, { json: JSON.stringify(value) });
    }
  }
  return fields;
}

function diffRecord(record, before, after) {
  const delta = {};
  for (const key of before.keys()) if (!after.has(key)) (delta.unset ??= []).push(key);
  for (const [key, current] of after) {
    const prev = before.get(key);
    if (current === prev) continue;
    if (current.text !== undefined && prev?.text !== undefined && current.text.startsWith(prev.text)) {
      if (current.text !== prev.text) delta[key + "Append"] = current.text.slice(prev.text.length);
    } else if (current.entries && prev?.entries) {
      const len = current.entries.length;
      const set = Object.create(null);
      let changed = len !== prev.entries.length;
      for (let i = 0; i < len; i++) {
        if (i >= prev.entries.length || current.entries[i] !== prev.entries[i]) {
          set[i] = record[key][i];
          changed = true;
        }
      }
      if (changed) delta[key + "Patch"] = { len, set };
    } else if (current.nested && prev?.nested) {
      const nested = diffRecord(record[key], prev.nested, current.nested);
      if (Object.keys(nested).length) delta.executionPatch = nested;
    } else if (!prev || !Object.hasOwn(current, "json") || current.json !== prev.json) {
      (delta.fields ??= Object.create(null))[key] = record[key];
    }
  }
  return delta;
}

function isActiveAgentMessage(m) {
  return Boolean(m && m.role === "agent" && (m.status === "streaming" || m.status === "stopping") && typeof m.id === "string" && m.id);
}

// Only recently active messages are delta candidates. Everything else can
// always fall back to sending a whole changed message.
function activeSnapshots(messages, reuse) {
  const result = new Map();
  const floor = Math.max(0, messages.length - 32);
  for (let i = messages.length - 1; i >= floor; i--) {
    const m = messages[i];
    if (isActiveAgentMessage(m)) {
      result.set(m.id, reuse?.get(m.id) || snapshot(m));
    }
  }
  if (reuse?.size && floor > 0) {
    let remaining = 0;
    for (const id of reuse.keys()) if (!result.has(id)) remaining++;
    if (remaining > 0) {
      for (let i = floor - 1; i >= 0 && remaining > 0; i--) {
        const m = messages[i];
        if (isActiveAgentMessage(m) && reuse.has(m.id) && !result.has(m.id)) {
          result.set(m.id, reuse.get(m.id));
          remaining--;
        }
      }
    }
  }
  return result;
}

function messageOrder(messages, previous) {
  // Reuse the already-validated order only after checking every position.
  // Equal lengths alone would silently lose reorders or replacements.
  if (previous && previous.length === messages.length) {
    let i = 0;
    while (i < previous.length && messages[i]?.id === previous[i]) i++;
    if (i === previous.length) return previous;
  }
  const ids = [], seen = new Set();
  for (const message of messages) {
    if (typeof message?.id !== "string" || !message.id || seen.has(message.id)) return null;
    seen.add(message.id);
    ids.push(message.id);
  }
  return ids;
}

function seedBaseline(session, indexed) {
  const messages = session.messages || [];
  const snapshots = activeSnapshots(messages);
  return { snapshots, order: indexed && snapshots.size ? messageOrder(messages) : null };
}

function fullFrame(session, child) {
  const type = child ? "child-session" : "session";
  return eventFrame(type, { type, session });
}

// One instance per publication. No serialization until a matching, writable
// reader requests a specific format. Parent and child frames share the diff.
function sessionFrames(session, baseRev, baseline, change) {
  const messages = session.messages || [];
  const frames = new Map();
  let order, changed, head, deltaBody, next, wantsDelta = false, wantsOrder = false;
  let index = -1;
  function layout() {
    if (order !== undefined) return order;
    order = messageOrder(messages, baseline?.order);
    if (!order) return null;
    changed = [];
    if (change.ids.size === 1) {
      index = order.lastIndexOf(change.ids.values().next().value);
      if (index >= 0) changed.push(messages[index]);
    } else if (change.ids.size > 1) {
      for (let i = 0; i < order.length; i++) {
        if (!change.ids.has(order[i])) continue;
        index = i;
        changed.push(messages[i]);
      }
    }
    const { messages: ignored, ...metadata } = session;
    head = metadata;
    return order;
  }
  function deltas() {
    if (deltaBody) return deltaBody;
    const replacements = [], edits = [];
    next = new Map(baseline?.snapshots);
    for (const message of changed) {
      const id = message.id, prior = next.get(id);
      if (prior) {
        const current = snapshot(message, prior, change.textOnly);
        edits.push({ id, ...diffRecord(message, prior, current) });
        next.set(id, current);
      } else if (change.fields?.get(id)?.size) {
        const edit = { id };
        for (const key of change.fields.get(id)) {
          if (message[key] === undefined) (edit.unset ??= []).push(key);
          else (edit.fields ??= Object.create(null))[key] = message[key];
        }
        edits.push(edit);
      } else {
        replacements.push(message);
      }
    }
    deltaBody = { messages: replacements, ...(edits.length ? { deltas: edits } : {}) };
    return deltaBody;
  }
  function frame(child, patch, delta, indexed) {
    wantsDelta ||= delta;
    wantsOrder ||= indexed;
    const type = child ? "child-session-patch" : "session-patch";
    if (!patch || !change || !layout()) {
      if (!frames.has(child)) frames.set(child, fullFrame(session, child));
      return frames.get(child);
    }
    const body = delta ? deltas() : { messages: changed };
    const single = indexed && order === baseline?.order && !body.messages.length && body.deltas?.length === 1;
    const key = type + (single ? ":indexed" : delta ? ":delta" : "");
    if (!frames.has(key)) {
      const positions = single ? { messageIndex: index, messageCount: order.length } : { messageIds: order };
      frames.set(key, eventFrame(type, {
        type, id: session.id, baseRev, rev: session.rev, session: head, ...positions, ...body,
      }));
    }
    return frames.get(key);
  }
  function finish() {
    if (!wantsDelta) return null;
    const snapshots = activeSnapshots(messages, next);
    return {
      snapshots,
      order: wantsOrder && snapshots.size ? (order === undefined ? messageOrder(messages) : order) : null,
    };
  }
  return { frame, finish };
}

module.exports = { seedBaseline, fullFrame, sessionFrames };
