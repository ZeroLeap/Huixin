"use strict";

// Keep insertion order when timestamps tie. Task ids end in random suffixes.
function queueRank(task) {
  return typeof task.queueOrder === "string" && task.queueOrder ? task.queueOrder : String(task.createdAt || "");
}
function byQueueRank(a, b) {
  return queueRank(a).localeCompare(queueRank(b)) || String(a.createdAt).localeCompare(String(b.createdAt));
}
function taskPriority(task) {
  const n = Number(task && task.priority);
  return Number.isFinite(n) && n > 0 ? Math.min(100, Math.floor(n)) : 0;
}
function steerBlocked(value) {
  return ["submitting", "unknown"].includes(value?.steerDelivery?.state);
}
function rootSessionIdOf(sessionId, sessions) {
  let cur = sessionId;
  const seen = new Set();
  while (cur && !seen.has(cur)) {
    seen.add(cur);
    const parentId = sessions?.[cur]?.parentSessionId;
    if (!parentId || !sessions[parentId]) break;
    cur = parentId;
  }
  return cur || sessionId;
}

function createQueueOrder() {
  // Only dispatch history survives the selection. A changed parent, priority,
  // reordered task or resolved steering receipt is visible on the next pass.
  const bySession = new Map();
  const byTree = new Map();
  let sequence = 0;

  function dispatched(sessionId, sessions) {
    bySession.set(sessionId, ++sequence);
    byTree.set(rootSessionIdOf(sessionId, sessions), sequence);
  }

  function heads(tasks, sessions, onTail) {
    const queued = Object.values(tasks).filter(task => task?.status === "queued").sort(byQueueRank);
    const held = new Map();
    for (const task of queued) {
      if (!held.has(task.sessionId) && steerBlocked(task)) held.set(task.sessionId, task.steerDelivery.requestId);
    }
    // A pending steer anywhere in a session holds its entire FIFO. Refresh
    // reasons in rank order, including tails which cannot yet be dispatched.
    const seen = new Set();
    const candidates = [];
    for (const task of queued) {
      const id = task.sessionId;
      if (held.has(id)) {
        onTail(task, { code: "steer-unconfirmed", requestId: held.get(id) });
      } else if (seen.has(id)) {
        onTail(task, null);
      } else {
        seen.add(id);
        candidates.push(task);
      }
    }
    if (candidates.length < 2) return candidates;
    // Sort only eligible heads. Compute each root once and let stable sort
    // preserve queue rank when priority and both round-robin clocks tie.
    return candidates.map(task => ({
      task, priority: taskPriority(task),
      tree: byTree.get(rootSessionIdOf(task.sessionId, sessions)) || 0,
      session: bySession.get(task.sessionId) || 0,
    })).sort((a, b) => {
      if (a.priority !== b.priority) return b.priority - a.priority;
      const left = a.task.prioritizedAt, right = b.task.prioritizedAt;
      if (a.priority > 0 && left && right && left !== right) return String(left).localeCompare(String(right));
      return a.tree - b.tree || a.session - b.session;
    }).map(row => row.task);
  }

  return { heads, dispatched };
}

module.exports = { createQueueOrder, rootSessionIdOf, queueRank, byQueueRank, taskPriority, steerBlocked };
