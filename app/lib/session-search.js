"use strict";

const { setImmediate: yieldToIO } = require("node:timers/promises");
const { canonical } = require("./project-menu");
const { messageResultText } = require("./message-result");
const { redactString } = require("../../probes/lib/redact");

const MiB = 1024 * 1024;
const MAX_SESSIONS = 10000, MAX_MESSAGES = 100000, MAX_MS = 3500;
const normalize = text => text.replace(/\s+/gu, " ").trim();
const scalar = (value, max) => typeof value === "string" ? value.slice(0, max) : "";

function parseQuery(params, projects) {
  const keys = [...params.keys()];
  const q = params.get("q") || "", limit = params.get("limit") ?? "20";
  const engine = (params.get("engine") || "").trim().toLowerCase();
  const project = (params.get("project") || "").trim();
  if (keys.length !== new Set(keys).size || keys.some(key => !["q", "limit", "engine", "project"].includes(key))
      || !q.trim() || q.length > 128 || !/^(?:[1-9]\d?|100)$/.test(limit)
      || engine && !/^[a-z0-9_-]{1,64}$/.test(engine) || project.length > 4096
      || [q, project].some(value => /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(value))) {
    throw Object.assign(new Error("检索参数无效"), { statusCode: 400 });
  }
  const registered = project && Object.hasOwn(projects || {}, project) && projects[project];
  return { query: normalize(q), limit: Number(limit), engine, project, path: canonical(registered?.path || project) };
}

// Search only persisted dialog text. In particular, do not fetch native logs
// or stringify tools, execution records, drafts, metadata or attachments.
function available(check, id) {
  if (!id || !check) return true;
  try { check(id); return true; }
  catch (error) {
    if ([403, 404, 409, 410].includes(error.statusCode)) return false;
    throw error;
  }
}

function visible(relay, session, filter) {
  return session && typeof session.id === "string" && session.id && relay.store.state.sessions[session.id] === session
    && !session.parentSessionId && !session.groupLane?.parentSessionId
    && !session.hidden && !session.deletedAt && !session.trashedAt && !session.purgedAt
    && (!filter.engine || filter.engine === scalar(session.engine, 64).toLowerCase())
    && (!filter.project || filter.project === session.project || filter.project === session.projectId
      || filter.path && filter.path === canonical(session.project))
    && available(relay.assertSessionContentAvailable, session.id);
}

function searchableText(text) {
  // The shared URL redactor considers each colon a possible user/password
  // separator. Bound its backtracking on malformed authorities, allowing IPv6.
  if (text.includes("://")) text = text.replace(/:\/\/[^/@\s]+/g, authority =>
    /^(?:[^:]*:){13}/.test(authority) ? "://[REDACTED]" : authority);
  return normalize(redactString(text));
}

// Offsets are UTF-16 code units into the exact, whitespace-normalized plain
// text rendered by shell.js. Do not return markup or split a surrogate pair.
function snippet(text, pattern, index) {
  let start = Math.max(0, index - 64), end = Math.min(text.length, pattern.lastIndex + 96);
  if (start && /[\uDC00-\uDFFF]/.test(text[start])) start--;
  if (end < text.length && /[\uDC00-\uDFFF]/.test(text[end])) end++;
  const prefix = start ? "…" : "", slice = text.slice(start, end);
  const matchRanges = [];
  pattern.lastIndex = 0;
  for (const match of slice.matchAll(pattern)) {
    const from = match.index + prefix.length;
    matchRanges.push([from, from + match[0].length]);
  }
  return { snippet: prefix + slice + (end < text.length ? "…" : ""), matchRanges };
}

async function searchSessions(relay, params, { signal } = {}) {
  const { store } = relay;
  const filter = parseQuery(params, store.state.projects), { query, limit } = filter;
  const deadline = AbortSignal.timeout(MAX_MS);
  const readSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const pattern = new RegExp(query.replace(/[.*+?^$(){}|[\]\\]/g, "\\$&"), "giu");
  const order = store.state.order;
  const sessions = Array.from(new Set(order.slice(0, MAX_SESSIONS)), id => store.state.sessions[id]).filter(Boolean)
    .sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));
  let truncated = order.length > MAX_SESSIONS, unavailableCount = 0, readCount = 0;
  // A mostly-ASCII history can contain as many UTF-16 units as file bytes.
  // Retain independent budgets for already-resident text and actual disk I/O.
  let messagesLeft = MAX_MESSAGES, charsLeft = 128 * MiB, bytesLeft = 128 * MiB;
  let nextYield = performance.now() + 6;
  const matches = [], retained = [];
  signal?.throwIfAborted();
  scan: for (const session of sessions) {
    if (performance.now() >= nextYield) { await yieldToIO(); nextYield = performance.now() + 6; }
    signal?.throwIfAborted();
    if (deadline.aborted) { truncated = true; break; }
    if (!visible(relay, session, filter)) continue;
    const bytes = store.sessionBodySize?.(session) ?? 0;
    if (bytes > bytesLeft || bytes > 16 * MiB) { truncated = true; continue; }
    bytesLeft -= bytes;
    const rev = session.rev;
    let messages;
    try {
      messages = store.readSessionMessages
        ? await store.readSessionMessages(session, { signal: readSignal }) : session.messages;
    } catch (error) {
      signal?.throwIfAborted();
      if (deadline.aborted) { truncated = true; break; }
      if (visible(relay, session, filter)) { unavailableCount++; truncated = true; }
      continue;
    }
    signal?.throwIfAborted();
    if (deadline.aborted) { truncated = true; break; }
    if (!visible(relay, session, filter)) continue;
    if (!Array.isArray(messages)) { unavailableCount++; truncated = true; continue; }
    readCount++;
    const sources = new Map();
    for (let i = messages.length - 1; i >= 0; i--) {
      if (performance.now() >= nextYield) {
        await yieldToIO();
        nextYield = performance.now() + 6;
        signal?.throwIfAborted();
        if (deadline.aborted) { truncated = true; break scan; }
      }
      if (!messagesLeft--) { truncated = true; break scan; }
      const msg = messages[i];
      if (!msg || msg.hidden || !["agent", "user", "assistant"].includes(msg.role)
          || !available(relay.assertNativeSourceAvailable, msg.nativeHistoryId)) continue;
      const body = msg.role === "user" ? msg.text : messageResultText(msg);
      if (typeof body !== "string" || !body) continue;
      if (body.length > charsLeft || body.length > 2 * MiB) { truncated = true; continue; }
      charsLeft -= body.length;
      pattern.lastIndex = 0;
      if (!pattern.test(query.includes(" ") ? normalize(body) : body)) continue;
      const text = searchableText(body);
      pattern.lastIndex = 0;
      const found = pattern.exec(text);
      if (!found) continue;
      const source = msg.nativeHistoryId || null;
      if (!sources.has(source)) {
        const group = { session, rev, source, count: 0 };
        sources.set(source, group);
        matches.push(group);
      }
      const group = sources.get(source);
      group.count++;
      if (retained.length >= limit) continue;
      retained.push({ group, hit: {
        sessionId: session.id, title: redactString(scalar(session.title, 512)),
        engine: scalar(session.engine, 64), project: scalar(session.project, 4096),
        updatedAt: scalar(session.updatedAt, 64), messageId: scalar(msg.id, 200), role: msg.role,
        ...snippet(text, pattern, found.index),
      } });
    }
  }
  if (!readCount && unavailableCount) throw Object.assign(new Error("会话正文暂时无法读取"), { statusCode: 503 });
  // Deletion, moving a project to trash or resetting a conversation may have
  // happened while awaiting another file. Revalidate before exposing counts too.
  let total = 0;
  for (const group of matches) {
    if (!visible(relay, group.session, filter) || !available(relay.assertNativeSourceAvailable, group.source)
        || group.session.rev !== group.rev) { truncated = true; continue; }
    total += group.count;
    group.allowed = true;
  }
  const hits = retained.filter(row => row.group.allowed).map(row => row.hit);
  return { query, total, hits, ...(truncated && { truncated }), ...(unavailableCount && { unavailableCount }) };
}

module.exports = { searchSessions };
